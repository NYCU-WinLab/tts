@AGENTS.md

# WinLab TTS

Text to speech with cloned voices at tts.winlab.tw: a Next.js app with its own Postgres (sign-in, API keys, voices, the job queue) on Carrel, and a GPU worker running IndexTTS-2 on a lab GPU box that only calls out to it. Built on the same skeleton as NYCU-WinLab/meet, gallery and portal; keep them alike.

## Rules

- **Every read and write is an action** in `lib/actions/<area>.ts`, made with `defineAction` and listed in `lib/actions/registry.ts`. Pages call `runAction(action, actor, input)`, `/v1` routes call the same actions as the API key's member, and `lib/mcp/server.ts` builds the MCP tools from the registry. Never write a separate MCP tool or a page-only query.
- **Only `lib/actions`, `lib/auth` and `lib/db` import `@/lib/db`.** `bun run actions:check` fails otherwise, and when an action is missing from the registry.
- **An action stays off MCP only with a reason** in `mcpExcludedBecause`, e.g. `create_api_key`, which mints a credential.
- **Action fields**: `name` snake_case (the tool name), `title` in Chinese (what members call it), `description` in English for agents, `kind` query or mutation, and `destructive: true` on a mutation that removes or overwrites something or takes access away (`actions:check` requires it for `delete_`, `remove_`, `rename_`, `edit_`, `unshare_`, `revoke_` and `unlink_` names). MCP sets `title`, `readOnlyHint` and `destructiveHint` on every tool from these, and `serverInfo. A mutation that deletes for good also sets `confirm: true` (`actions:check` requires it for `delete_`): over MCP it takes 2 calls, the portal's shape (`lib/mcp/confirm.ts`): `dry_run: true` changes nothing and returns a preview with a confirm code, and only the same arguments with that code run it; without one it is refused with `confirm_required`, with a wrong or expired one with `confirm_mismatch`. Every tool refuses an argument it does not know (`lib/mcp/tool-input.ts`). Pages run actions directly.version` is `package.json`'s SemVer version: raise it when the tools or their behaviour change.
- **Permissions live in the action's `run`**, checked against `actor.userId`; a page, an API key and an MCP call get the same answer.
- **The /v1 API follows OpenAI** (`/v1/audio/speech`, `/v1/audio/voice_consents`, `/v1/audio/voices`): same paths, fields and error shape, so OpenAI SDKs work with `base_url` changed. Extensions (voices called by lab account name, `GET` lists) add fields; they never rename OpenAI's.
- **The worker only calls out.** It sits behind NAT, long-polls `/api/worker/next` with `WORKER_TOKEN`, fetches recordings from `/api/worker/audio/...` and posts results to `/api/worker/jobs/<id>`. The queue is the `jobs` table (`lib/actions/jobs.ts`); callers wait on the row.
- **Consent before cloning.** A member's voice needs a verified consent recording (the fixed sentence in `CONSENT_SENTENCES`, checked by Whisper) and a sample of the same speaker (checked by ECAPA). Each member has one voice, named after them. An admin (`TTS_ADMINS`) may add a member's voice with a consent note saying how the speaker agreed (`owner` in `create_voice`); it belongs to that member.
- **Schema**: edit `lib/db/*.ts`, run `bun run db:generate`, commit the SQL in `drizzle/`. Tables are snake_case plurals; the Better Auth tables keep its model names as export keys.
- **Members only.** Every page calls `requireActor`. The open routes are sign-in, `/v1` (API key), `/api/worker` (worker token), `/mcp` (Keycloak access token for `tts-mcp`), `/oauth` (the MCP sign-in) and `/a/<job>/<secret>.<ext>`, the 24-hour audio link `speak` returns.
- **MCP sign-in goes through TTS' own OAuth server** (`lib/auth/mcp-oauth.ts`, `/oauth/*`), the portal's and the viewer's design: client ID metadata documents first, dynamic registration as fallback, the preset client `tts-mcp` for the lab plugin, a consent page before Keycloak for every other client, and nothing stored. Every sign-in goes on to Keycloak as `tts-mcp`, so the tokens are Keycloak's and bound to this `/mcp`. Redirects are an allowlist (hosted callbacks, loopback, the Gemini relay); widen it only on purpose.
- **Observability**: actions run in a span (`action <name>`, with `via` web, api or mcp); send ids and counts, never the text or the audio.

## Patched dependencies

`patches/` holds `bun patch` files, applied by `bun install`.

- `@better-auth/core`: a refused request (4xx) no longer marks its span as an error; 5xx and exceptions still do. When you upgrade better-auth, make the patch again for the new version. `lib/auth/spans.test.ts` fails without it.

## Verify

`bun run typecheck && bun run lint && bun run format:check && bun run tokens:check && bun run actions:check && bun test lib/auth lib/mcp && bun run build`, on the sandbox, not the MacBook. Then on https://tts.winlab.tw: make a key on /keys, `curl /v1/audio/speech` with voice `cctseng` and play the file; record a voice on /voices and speak in it.
