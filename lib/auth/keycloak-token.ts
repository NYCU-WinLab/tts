import { and, eq, sql } from "drizzle-orm"
import { createRemoteJWKSet, errors, jwtVerify } from "jose"

import { db } from "@/lib/db"
import { account, user } from "@/lib/db/schema"
import { findKeycloakUser, type KeycloakUser } from "@/lib/keycloak"

// MCP clients sign in at Keycloak (realm winlab) with the public client
// tts-mcp, and /mcp takes the Keycloak access token. The issuer and its keys
// come from KEYCLOAK_ISSUER, never from the token, and the audience must be
// this server's /mcp (an audience mapper on tts-mcp puts it there).

const issuer = () => process.env.KEYCLOAK_ISSUER!
// Only tokens this client asked for: another client given the same
// audience scope by mistake still cannot act for members here.
const mcpClient = () => process.env.KEYCLOAK_MCP_CLIENT_ID?.trim() || "tts-mcp"
let keys: ReturnType<typeof createRemoteJWKSet> | null = null
const jwks = () =>
  (keys ??= createRemoteJWKSet(
    new URL(`${issuer()}/protocol/openid-connect/certs`)
  ))

export type McpCaller = {
  userId: string
  clientId: string
  scopes: string[]
  expiresAt?: number
}

export class TokenRefused extends Error {
  constructor(
    readonly status: 401 | 403 | 503,
    message: string
  ) {
    super(message)
  }
}

/** The member a Keycloak access token acts for, or TokenRefused. */
export async function verifyKeycloakToken(
  token: string,
  audience: string
): Promise<McpCaller> {
  let claims
  try {
    ;({ payload: claims } = await jwtVerify(token, jwks(), {
      issuer: issuer(),
      audience,
    }))
  } catch (error) {
    // Keycloak's keys out of reach is an outage, not a bad token: a 401
    // would send every client back to sign in again.
    // jose throws a bare JOSEError when the key set answers non-200.
    if (
      !(error instanceof errors.JOSEError) ||
      error.constructor === errors.JOSEError ||
      error instanceof errors.JWKSTimeout ||
      error instanceof errors.JWKSInvalid
    )
      throw new TokenRefused(503, "cannot reach Keycloak to check the token")
    throw new TokenRefused(401, "invalid token")
  }
  // An ID token can carry the same issuer; only access tokens are Bearer.
  if (claims.typ !== "Bearer" || typeof claims.sub !== "string")
    throw new TokenRefused(401, "not an access token")
  if (claims.azp !== mcpClient())
    throw new TokenRefused(401, "token not issued for this MCP server")
  // The member is whoever signed in here with this Keycloak account. Someone
  // who connects over MCP before ever opening the website is made a member
  // here the way the website sign-in would.
  const userId =
    (await linkedUser(claims.sub)) ?? (await firstConnect(claims.sub))
  return {
    userId,
    clientId: claims.azp,
    scopes: String(claims.scope ?? "")
      .split(" ")
      .filter(Boolean),
    expiresAt: claims.exp,
  }
}

async function linkedUser(sub: string): Promise<string | null> {
  const [link] = await db
    .select({ userId: account.userId })
    .from(account)
    .where(and(eq(account.providerId, "keycloak"), eq(account.accountId, sub)))
  return link?.userId ?? null
}

/** The website sign-in's name: chinese_name, else the full name, else the
 * username (mapProfileToUser in lib/auth). */
export function profileName(kc: KeycloakUser): string {
  return (
    kc.attributes?.chinese_name?.[0]?.trim() ||
    [kc.firstName, kc.lastName].filter(Boolean).join(" ").trim() ||
    kc.username
  )
}

/**
 * Creates the member for a Keycloak account that has never signed in here,
 * from Keycloak's own record (not the token), so the account must still be
 * enabled. Like the website, it never joins an existing member that has the
 * same email (accountLinking is off): a TTS admin sorts that out.
 */
async function firstConnect(sub: string): Promise<string> {
  let kc: KeycloakUser | null
  try {
    kc = await findKeycloakUser(sub)
  } catch {
    throw new TokenRefused(503, "cannot reach Keycloak to check membership")
  }
  if (!kc || kc.enabled !== true)
    throw new TokenRefused(403, "no longer a lab member")
  // Better Auth keeps emails in lower case; match it.
  const email = kc.email?.trim().toLowerCase()
  if (!email)
    throw new TokenRefused(
      403,
      "your lab account has no email; ask a lab admin to add one"
    )
  try {
    return await db.transaction(async (tx) => {
      // Two first calls at once must not make two members.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${sub}))`)
      const [link] = await tx
        .select({ userId: account.userId })
        .from(account)
        .where(
          and(eq(account.providerId, "keycloak"), eq(account.accountId, sub))
        )
      if (link) return link.userId
      const [taken] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, email))
      if (taken)
        throw new TokenRefused(
          403,
          "another TTS member already has your email; ask a TTS admin"
        )
      const [created] = await tx
        .insert(user)
        .values({
          name: profileName(kc),
          email,
          emailVerified: kc.emailVerified === true,
          username: kc.username,
        })
        .returning({ id: user.id })
      await tx.insert(account).values({
        accountId: sub,
        providerId: "keycloak",
        userId: created.id,
        updatedAt: new Date(),
      })
      return created.id
    })
  } catch (error) {
    // The website sign-in made the same member at the same moment, or another
    // account took this email: the unique email index stops the second row.
    if (!isUniqueViolation(error)) throw error
    const userId = await linkedUser(sub)
    if (userId) return userId
    throw new TokenRefused(
      403,
      "another TTS member already has your email; ask a TTS admin"
    )
  }
}

function isUniqueViolation(error: unknown): boolean {
  for (
    let e = error;
    e && typeof e === "object";
    e = (e as { cause?: unknown }).cause
  )
    if ((e as { code?: unknown }).code === "23505") return true
  return false
}
