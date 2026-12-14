// The queue between the web app and the GPU worker. The worker sits behind
// NAT on another network, so it only calls out: it long-polls
// /api/worker/next for a job, fetches what it needs, and posts the result to
// /api/worker/jobs/<id>. Callers wait on the row. Not actions: only the
// worker routes and the actions in this folder use these.
import { createHash, timingSafeEqual } from "node:crypto"

import { and, eq, gte, lt, ne, sql } from "drizzle-orm"

import { db } from "@/lib/db"
import { job, voice, voiceConsent } from "@/lib/db/schema"

export type JobKind = "speech" | "transcription" | "consent" | "voice"

/** A job the worker has not reported on in this long went with a crash. */
const RUNNING_TIMEOUT_MS = 5 * 60 * 1000
/** A job the worker took this many times and crashed on each fails, so a
 * request that crashes the worker cannot hold the queue for good. */
const MAX_ATTEMPTS = 2
/** The secret link to a speech result works this long; the member's own
 * history keeps the audio until they delete it. */
export const RESULT_TTL_MS = 24 * 60 * 60 * 1000
/** The worker counts as online while it polled this recently. */
const ONLINE_MS = 60 * 1000

// Next bundles this module into each route and page separately, so a plain
// module variable would hold one copy per bundle: the worker routes would
// see the worker while pages call it offline. One value per process instead.
const seen = globalThis as unknown as { ttsWorkerSeenAt?: number }

function markWorkerSeen() {
  seen.ttsWorkerSeenAt = Date.now()
}

export function workerOnline() {
  return Date.now() - (seen.ttsWorkerSeenAt ?? 0) < ONLINE_MS
}

/** Checks the worker's bearer token in constant time. */
export function isWorker(authorization: string | null) {
  const expected = process.env.WORKER_TOKEN
  const given = authorization?.replace(/^Bearer\s+/i, "")
  if (!expected || !given) return false
  const a = createHash("sha256").update(given).digest()
  const b = createHash("sha256").update(expected).digest()
  return timingSafeEqual(a, b)
}

/** Queues a job. With maxPending, refuses (returns null) when the member
 * already has that many waiting or running; a per-member lock makes the
 * count and the insert one step, so parallel requests cannot pass it. */
export async function enqueue(
  values: {
    kind: JobKind
    userId: string
    params: Record<string, unknown>
    chars?: number
    via: string
    linkSecret?: string
    input?: Buffer
  },
  maxPending?: number
) {
  return db.transaction(async (tx) => {
    if (maxPending !== undefined) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${values.userId}))`
      )
      const [row] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(job)
        .where(
          and(
            eq(job.userId, values.userId),
            sql`${job.status} in ('queued','running')`
          )
        )
      if (row.n >= maxPending) return null
    }
    const [row] = await tx.insert(job).values(values).returning({ id: job.id })
    return row.id
  })
}

/** Waits until the worker finishes the job or the time runs out. */
export async function waitFor(id: string, timeoutMs: number) {
  const until = Date.now() + timeoutMs
  for (let delay = 100; ; delay = Math.min(delay * 1.5, 500)) {
    const [row] = await db
      .select({
        status: job.status,
        error: job.error,
        seconds: job.seconds,
        resultMime: job.resultMime,
      })
      .from(job)
      .where(eq(job.id, id))
    if (!row) throw new Error("工作不見了")
    if (row.status === "done" || row.status === "failed") return row
    if (Date.now() > until) {
      // A transcription nobody waits for is dropped even while running, so
      // its recording goes now; the worker's late report is then refused.
      await db
        .update(job)
        .set({
          status: "failed",
          error: "timeout",
          input: null,
          params: sql`${job.params} - 'expected'`,
          finishedAt: new Date(),
        })
        .where(
          and(
            eq(job.id, id),
            eq(job.kind, "transcription"),
            sql`${job.status} in ('queued','running')`
          )
        )
      // Nobody waits for it any more: drop it if the worker has not started,
      // and reject the consent or voice it was checking.
      const dropped = await db
        .update(job)
        .set({
          status: "failed",
          error: "timeout",
          input: null,
          finishedAt: new Date(),
        })
        .where(and(eq(job.id, id), eq(job.status, "queued")))
        .returning({ kind: job.kind, params: job.params })
      for (const { kind, params } of dropped) {
        if (kind === "consent")
          await db
            .update(voiceConsent)
            .set({ status: "rejected", reason: "檢查逾時" })
            .where(eq(voiceConsent.id, String(params.consentId)))
        if (kind === "voice")
          await db
            .update(voice)
            .set({ status: "rejected", reason: "檢查逾時" })
            .where(eq(voice.id, String(params.voiceId)))
      }
      throw new Error("語音產生逾時，請稍後再試")
    }
    await new Promise((resolve) => setTimeout(resolve, delay))
  }
}

/** A recording to transcribe and its transcript are kept no longer than
 * this, even when the request that waited on them never came back. */
const TRANSCRIPTION_KEEP_MS = 10 * 60 * 1000

/** Clears what old transcription jobs hold: the recording, the transcript
 * and the expected text. The row stays, for usage counts. */
export async function sweepTranscriptions() {
  await db
    .update(job)
    .set({
      status: sql`case when ${job.status} in ('queued','running') then 'failed' else ${job.status} end`,
      error: sql`case when ${job.status} in ('queued','running') then 'expired' else ${job.error} end`,
      finishedAt: sql`coalesce(${job.finishedAt}, now())`,
      input: null,
      result: null,
      params: sql`${job.params} - 'expected'`,
    })
    .where(
      and(
        eq(job.kind, "transcription"),
        lt(job.createdAt, new Date(Date.now() - TRANSCRIPTION_KEEP_MS)),
        sql`(${job.input} is not null or ${job.result} is not null or ${job.params} ? 'expected')`
      )
    )
}

/** Gives the oldest queued job to the worker, or null after waitMs. */
export async function claimNext(worker: string, waitMs: number) {
  markWorkerSeen()
  await sweepTranscriptions()
  // A job left running by a worker that died goes back in the queue once;
  // after a second crash it fails, with its consent or voice rejected.
  const stale = and(
    eq(job.status, "running"),
    ne(job.kind, "transcription"),
    lt(job.startedAt, new Date(Date.now() - RUNNING_TIMEOUT_MS))
  )
  // One transaction, so a failed job never leaves its check pending.
  await db.transaction(async (tx) => {
    const crashed = await tx
      .update(job)
      .set({
        status: "failed",
        error: "worker crashed",
        input: null,
        finishedAt: new Date(),
      })
      .where(and(stale, gte(job.attempts, MAX_ATTEMPTS)))
      .returning({ kind: job.kind, params: job.params })
    for (const { kind, params } of crashed) {
      if (kind === "consent")
        await tx
          .update(voiceConsent)
          .set({ status: "rejected", reason: "檢查失敗" })
          .where(eq(voiceConsent.id, String(params.consentId)))
      if (kind === "voice")
        await tx
          .update(voice)
          .set({ status: "rejected", reason: "檢查失敗" })
          .where(eq(voice.id, String(params.voiceId)))
    }
  })
  await db.update(job).set({ status: "queued", startedAt: null }).where(stale)
  const until = Date.now() + waitMs
  for (;;) {
    const claimed = await db.execute<{ id: string }>(sql`
      update ${job}
      set status = 'running', started_at = now(), attempts = attempts + 1
      where id = (
        select id from ${job} where status = 'queued'
        order by created_at limit 1 for update skip locked
      )
      returning id`)
    const id = claimed.rows[0]?.id
    if (id) {
      // attempt tells a report from this claim apart from a late one of an
      // earlier claim of the same job; the worker sends it back.
      const [row] = await db
        .select({
          id: job.id,
          kind: job.kind,
          params: job.params,
          attempt: job.attempts,
        })
        .from(job)
        .where(eq(job.id, id))
      return row
    }
    if (Date.now() > until) return null
    markWorkerSeen()
    await new Promise((resolve) => setTimeout(resolve, 300))
    void worker
  }
}

/** What the worker reports for a job. Audio for speech; a verdict for checks. */
export type JobReport =
  | { kind: "speech"; audio: Buffer; mime: string; seconds: number }
  | {
      kind: "consent"
      ok: boolean
      transcript: string
      score: number
      reason?: string
    }
  | {
      kind: "voice"
      ok: boolean
      similarity: number
      embedding?: number[]
      reason?: string
    }
  | { kind: "transcription"; result: Transcript }
  | { kind: "error"; error: string }

/** What the worker heard in a recording. With expected text it also scores
 * how closely the reading matches it (pinyin without tones for Chinese) and
 * lists the stretches that differ. */
export type Transcript = {
  text: string
  language: string
  duration: number
  /** Timed stretches of speech, in seconds; workers before 2026-11-17 send none. */
  segments?: { start: number; end: number; text: string }[]
  words?: { word: string; start: number; end: number }[]
  expected_score?: number
  differences?: { expected: string; heard: string; reading: string }[]
}

export async function finishJob(
  id: string,
  report: JobReport,
  attempt?: number
) {
  const [row] = await db
    .select({
      kind: job.kind,
      params: job.params,
      status: job.status,
      attempts: job.attempts,
    })
    .from(job)
    .where(eq(job.id, id))
  if (!row || row.status !== "running") return false
  // A report from an earlier attempt of a requeued job is stale. Workers
  // from before the attempt number send none and are taken as before.
  if (attempt !== undefined && attempt !== row.attempts) return false
  const finishedAt = new Date()

  // Every write below takes the job only while it is still running, so of
  // 2 reports racing (a retry, a requeued job's first run) only one lands.
  const running = and(
    eq(job.id, id),
    eq(job.status, "running"),
    eq(job.attempts, row.attempts)
  )

  if (report.kind === "error") {
    // One transaction, so a failed job never leaves its check pending.
    return db.transaction(async (tx) => {
      const taken = await tx
        .update(job)
        .set({
          status: "failed",
          error: report.error.slice(0, 500),
          input: null,
          finishedAt,
        })
        .where(running)
        .returning({ id: job.id })
      if (taken.length === 0) return false
      // A check that failed to run leaves its consent or voice rejected.
      if (row.kind === "consent")
        await tx
          .update(voiceConsent)
          .set({ status: "rejected", reason: "檢查失敗" })
          .where(eq(voiceConsent.id, String(row.params.consentId)))
      if (row.kind === "voice")
        await tx
          .update(voice)
          .set({ status: "rejected", reason: "檢查失敗" })
          .where(eq(voice.id, String(row.params.voiceId)))
      return true
    })
  }
  if (report.kind !== row.kind) return false

  if (report.kind === "transcription") {
    // The recording goes as soon as it is heard; the transcript stays as
    // the result for the request waiting on it. Only a job still running
    // takes it: one that timed out or expired meanwhile stays cleared.
    const taken = await db
      .update(job)
      .set({
        status: "done",
        input: null,
        result: Buffer.from(JSON.stringify(report.result)),
        resultMime: "application/json",
        seconds: report.result.duration,
        finishedAt,
      })
      .where(running)
      .returning({ id: job.id })
    return taken.length > 0
  }

  return db.transaction(async (tx) => {
    if (report.kind === "speech") {
      const taken = await tx
        .update(job)
        .set({
          status: "done",
          result: report.audio,
          resultMime: report.mime,
          seconds: report.seconds,
          finishedAt,
        })
        .where(running)
        .returning({ id: job.id })
      return taken.length > 0
    }
    const taken = await tx
      .update(job)
      .set({ status: "done", finishedAt })
      .where(running)
      .returning({ id: job.id })
    if (taken.length === 0) return false
    if (report.kind === "consent")
      await tx
        .update(voiceConsent)
        .set({
          status: report.ok ? "verified" : "rejected",
          transcript: report.transcript.slice(0, 1000),
          score: report.score,
          reason: report.ok ? null : (report.reason ?? "內容和句子不符"),
        })
        .where(eq(voiceConsent.id, String(row.params.consentId)))
    else {
      const voiceId = String(row.params.voiceId)
      const copied =
        report.ok && report.embedding
          ? await copiedVoice(voiceId, report.embedding)
          : null
      await tx
        .update(voice)
        .set({
          status: report.ok && !copied ? "ready" : "rejected",
          similarity: report.similarity,
          // Only a ready voice keeps its embedding: a rejected sample
          // must not block someone else's voice.
          embedding: report.ok && !copied ? (report.embedding ?? null) : null,
          reason: copied
            ? `和「${copied}」的聲音太像`
            : report.ok
              ? null
              : (report.reason ?? "和同意錄音不是同一人"),
        })
        .where(eq(voice.id, voiceId))
      if (report.ok && !copied) await keepNewest(tx, voiceId)
    }
    return true
  })
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Each member has one voice: the newest one that passed. When a voice
 * passes, the owner's older voices go; if a newer one passed first, this one
 * goes instead. A lock per owner keeps two checks from deleting each other.
 * Speech still queued in a deleted voice fails at once. */
async function keepNewest(tx: Tx, voiceId: string) {
  const [self] = await tx
    .select({ userId: voice.userId })
    .from(voice)
    .where(eq(voice.id, voiceId))
  if (!self) return
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${"voice:" + self.userId}))`
  )
  // Compared in SQL: created_at has microseconds a JS Date would drop.
  const created = sql`(select created_at from ${voice} where id = ${voiceId})`
  const [newer] = await tx
    .select({ id: voice.id })
    .from(voice)
    .where(
      and(
        eq(voice.userId, self.userId),
        eq(voice.status, "ready"),
        ne(voice.id, voiceId),
        sql`${voice.createdAt} >= ${created}`
      )
    )
    .limit(1)
  const gone = await tx
    .delete(voice)
    .where(
      newer
        ? eq(voice.id, voiceId)
        : and(
            eq(voice.userId, self.userId),
            ne(voice.id, voiceId),
            sql`${voice.createdAt} <= ${created}`
          )
    )
    .returning({ id: voice.id })
  for (const { id } of gone)
    await tx
      .update(job)
      .set({
        status: "failed",
        error: "voice replaced",
        finishedAt: new Date(),
      })
      .where(
        and(eq(job.status, "queued"), sql`${job.params}->>'voiceId' = ${id}`)
      )
}

/** A member's new voice that sounds like a voice someone else owns is
 * refused, even with a consent: the consent could have been spoken by a
 * cloned voice. Voices an admin made skip the check. */
export const COPY_MAX_SIMILARITY = 0.6

const cosine = (a: number[], b: number[]) => {
  let dot = 0,
    na = 0,
    nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return dot / Math.sqrt(na * nb)
}

async function copiedVoice(voiceId: string, embedding: number[]) {
  const [self] = await db
    .select({ userId: voice.userId, builtin: voice.builtin })
    .from(voice)
    .where(eq(voice.id, voiceId))
  if (!self || self.builtin) return null
  const others = await db
    .select({ name: voice.name, embedding: voice.embedding })
    .from(voice)
    .where(
      and(
        sql`${voice.embedding} is not null`,
        eq(voice.status, "ready"),
        sql`${voice.id} <> ${voiceId}`,
        ne(voice.userId, self.userId)
      )
    )
  for (const other of others)
    if (
      other.embedding?.length === embedding.length &&
      cosine(other.embedding, embedding) >= COPY_MAX_SIMILARITY
    )
      return other.name
  return null
}

/** Audio the worker needs: a voice's sample, a consent recording, or the
 * recording of a transcription job it is running. */
export async function workerAudio(
  kind: "voice" | "consent" | "job",
  id: string
) {
  if (kind === "job") {
    const [row] = await db
      .select({ audio: job.input, params: job.params })
      .from(job)
      .where(
        and(
          eq(job.id, id),
          eq(job.kind, "transcription"),
          eq(job.status, "running")
        )
      )
    return row?.audio
      ? {
          audio: row.audio,
          mime: String(row.params.mime ?? "application/octet-stream"),
        }
      : null
  }
  if (kind === "voice") {
    const [row] = await db
      .select({ audio: voice.sample, mime: voice.mime })
      .from(voice)
      .where(eq(voice.id, id))
    return row ?? null
  }
  const [row] = await db
    .select({ audio: voiceConsent.recording, mime: voiceConsent.mime })
    .from(voiceConsent)
    .where(eq(voiceConsent.id, id))
  return row ?? null
}

/** A finished speech job's audio, when its link secret matches. */
export async function speechAudio(id: string, secret: string) {
  const [row] = await db
    .select({
      audio: job.result,
      mime: job.resultMime,
      linkSecret: job.linkSecret,
      finishedAt: job.finishedAt,
    })
    .from(job)
    .where(and(eq(job.id, id), eq(job.kind, "speech"), eq(job.status, "done")))
  if (!row?.audio || !row.linkSecret || !row.finishedAt) return null
  const a = createHash("sha256").update(row.linkSecret).digest()
  const b = createHash("sha256").update(secret).digest()
  if (!timingSafeEqual(a, b)) return null
  if (Date.now() - row.finishedAt.getTime() > RESULT_TTL_MS) return null
  return { audio: row.audio, mime: row.mime ?? "audio/mpeg" }
}

/** A finished speech job's audio, for the request that just waited on it. */
export async function speechAudioById(id: string) {
  const [row] = await db
    .select({ audio: job.result, mime: job.resultMime })
    .from(job)
    .where(and(eq(job.id, id), eq(job.status, "done")))
  return row?.audio
    ? { audio: row.audio, mime: row.mime ?? "audio/mpeg" }
    : null
}

/** A finished speech job's audio, for the member who made it: their
 * history keeps every result until they delete it. */
export async function ownSpeechAudio(userId: string, id: string) {
  const [row] = await db
    .select({ audio: job.result, mime: job.resultMime })
    .from(job)
    .where(
      and(
        eq(job.id, id),
        eq(job.userId, userId),
        eq(job.kind, "speech"),
        eq(job.status, "done")
      )
    )
  return row?.audio
    ? { audio: row.audio, mime: row.mime ?? "audio/mpeg" }
    : null
}
