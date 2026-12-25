/**
 * Session event spool for the central DSH session hub (M-966 / S6).
 *
 * A `dsh-runtime` on a worker machine owns its transcript in that machine's
 * local dsh session store. MMX reads transcripts and fleet telemetry from one
 * central DSH 0.3.0 server, so the worker forwards its session events there.
 *
 * Forwarding must never change how the agent runs:
 *
 * - `record()` is synchronous from the caller's point of view. It only mutates
 *   an in-memory queue and schedules a disk write; it never awaits the network.
 * - The HTTP flush runs on a background timer with retries and backoff. A dead
 *   hub, a 5xx, or a DSH restart only delays the flush; events stay on local
 *   disk and are retried, so nothing is lost.
 * - Events are keyed by `(sessionId, seq)`. DSH assigns a monotonically
 *   increasing `seq` per session, so a seq already spooled is dropped. This
 *   also makes a retry after a partial success idempotent for the hub.
 *
 * The on-disk representation is one JSON file per session holding the pending
 * events plus the session's cwd. Writes are atomic (write a sibling, rename),
 * so a process killed mid-flush leaves either the old or the new file, never a
 * torn one. A later runtime process with the same spool dir picks it up again.
 */
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** Wire shape of one spooled event. `data` is the raw dsh event payload. */
export interface SpooledEvent {
  type: string
  seq: number
  data: unknown
  /** How a message event joins the surface; the hub cannot append one without it. */
  surfaceOp?: unknown
  sourceEventSeqs?: unknown
}

/** Session id plus the events pending for it. */
interface SessionSpoolFile {
  cwd?: string
  events: SpooledEvent[]
}

export interface SessionHubSpoolOptions {
  /** Base URL of the DSH server that hosts the session hub. */
  hubUrl: string
  /** Bearer token presented to the hub ingest endpoint. */
  token: string
  /** Directory for the local spool files. */
  dir: string
  /** Events per HTTP batch (default 200). */
  batchSize?: number
  /** Background flush period in milliseconds (default 1000). */
  flushIntervalMs?: number
  /** Retries per batch before giving up on it (default 10). */
  maxRetries?: number
  /** Per-request timeout in milliseconds (default 5000). */
  requestTimeoutMs?: number
  /** Injectable fetch (tests); defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch
  /** Injectable warning sink (tests); defaults to stderr. */
  warn?: (message: string) => void
}

type Fetch = typeof globalThis.fetch

const DEFAULT_BATCH_SIZE = 200
const DEFAULT_FLUSH_INTERVAL_MS = 1000
const DEFAULT_MAX_RETRIES = 10
const DEFAULT_REQUEST_TIMEOUT_MS = 5000
const HUB_PATH_PREFIX = '/multica/session-hub/sessions'

/** Filesystem-safe session id. Validation keeps the spool inside `dir`. */
function spoolFileName(sessionId: string): string | undefined {
  if (sessionId === '' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)) return undefined
  return `${sessionId}.json`
}

/** Extract the fields we forward from a dsh event without depending on its full type. */
function toSpooledEvent(event: SessionEvent): SpooledEvent {
  const { data, surfaceOp, sourceEventSeqs } = event as { data?: unknown; surfaceOp?: unknown; sourceEventSeqs?: unknown }
  return {
    type: event.type,
    seq: event.seq,
    data,
    ...(surfaceOp === undefined ? {} : { surfaceOp }),
    ...(sourceEventSeqs === undefined ? {} : { sourceEventSeqs }),
  }
}

/**
 * Forward local dsh session events to the central session hub.
 *
 * Constructing a spool does not start any work. Call `start()` once the runtime
 * is ready and `record()` for each `session/event`; call `stop()` on exit.
 */
export class SessionHubSpool {
  private readonly hubUrl: string
  private readonly token: string
  private readonly dir: string
  private readonly batchSize: number
  private readonly flushIntervalMs: number
  private readonly maxRetries: number
  private readonly requestTimeoutMs: number
  private readonly fetch: Fetch
  private readonly warn: (message: string) => void

  private readonly pending = new Map<string, SessionSpoolFile>()
  private readonly highestSeq = new Map<string, number>()
  private readonly attempts = new Map<string, number>()
  private readonly nextAttemptAt = new Map<string, number>()
  private readonly writes = new Map<string, Promise<void>>()
  private timer: ReturnType<typeof setInterval> | undefined
  private flushing = false
  private flushingPromise: Promise<void> | undefined
  private stopped = false

  constructor(options: SessionHubSpoolOptions) {
    this.hubUrl = options.hubUrl.replace(/\/+$/, '')
    this.token = options.token
    this.dir = options.dir
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.fetch = options.fetch ?? globalThis.fetch
    this.warn = options.warn ?? ((message) => process.stderr.write(`multica-dsh-runtime: session spool: ${message}\n`))
  }

  /** True when a hub URL and token were both configured. */
  static isConfigured(hubUrl: string | undefined, token: string | undefined): boolean {
    return typeof hubUrl === 'string' && hubUrl !== '' && typeof token === 'string' && token !== ''
  }

  /**
   * Load any spool files left by an earlier process. Missing or corrupt files
   * are ignored (a torn write is never fatal to a run); a bad file is reported
   * once so a wrong spool dir is visible rather than silently dropping events.
   */
  async load(): Promise<void> {
    let names: string[]
    try {
      names = await readdir(this.dir)
    } catch {
      return // no spool dir yet — nothing to recover
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const sessionId = name.slice(0, -'.json'.length)
      if (spoolFileName(sessionId) !== name) continue
      try {
        const raw = await readFile(join(this.dir, name), 'utf8')
        const parsed = JSON.parse(raw) as SessionSpoolFile
        if (!Array.isArray(parsed.events)) continue
        const events = parsed.events.filter(
          (event): event is SpooledEvent =>
            event !== null &&
            typeof event === 'object' &&
            typeof event.type === 'string' &&
            typeof event.seq === 'number',
        )
        this.pending.set(sessionId, { cwd: parsed.cwd, events })
        for (const event of events) {
          this.highestSeq.set(sessionId, Math.max(this.highestSeq.get(sessionId) ?? -1, event.seq))
        }
      } catch {
        this.warn(`ignoring unreadable spool file ${name}`)
      }
    }
  }

  /** Start the background flush timer. Idempotent. */
  start(): void {
    if (this.timer !== undefined || this.stopped) return
    this.timer = setInterval(() => void this.flush(), this.flushIntervalMs)
    // A timer must not keep the runtime process alive after its run ends.
    this.timer.unref?.()
  }

  /** Stop the background flush timer. Pending events remain on disk. */
  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /**
   * Record events for a session. Non-blocking: the caller never awaits the
   * network, and a duplicate seq is dropped rather than forwarded twice.
   */
  record(sessionId: string, cwd: string | undefined, ...events: readonly SessionEvent[]): void {
    if (spoolFileName(sessionId) === undefined) {
      this.warn(`ignoring event for unsafe session id ${JSON.stringify(sessionId)}`)
      return
    }
    const highest = this.highestSeq.get(sessionId) ?? -1
    const fresh = events.filter(event => event.seq > highest).map(toSpooledEvent)
    const newest = fresh.at(-1)
    if (newest === undefined) return
    this.highestSeq.set(sessionId, newest.seq)

    let session = this.pending.get(sessionId)
    if (session === undefined) {
      session = { cwd, events: [] }
      this.pending.set(sessionId, session)
    } else if (cwd !== undefined && session.cwd === undefined) {
      session.cwd = cwd
    }
    for (const event of fresh) session.events.push(event)
    void this.persist(sessionId)
  }

  /** Atomically write one session's pending events to disk. */
  private async persist(sessionId: string): Promise<void> {
    const name = spoolFileName(sessionId)
    if (name === undefined) return
    const previous = this.writes.get(sessionId) ?? Promise.resolve()
    const write = previous
      .catch(() => undefined)
      .then(async () => {
        const session = this.pending.get(sessionId)
        const target = join(this.dir, name)
        if (session === undefined || session.events.length === 0) {
          await rm(target, { force: true })
          return
        }
        await mkdir(dirname(target), { recursive: true })
        const temp = `${target}.${process.pid}.tmp`
        await writeFile(temp, JSON.stringify(session), 'utf8')
        await rename(temp, target)
      })
    this.writes.set(sessionId, write)
    try {
      await write
    } catch (error) {
      this.warn(`could not persist session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      if (this.writes.get(sessionId) === write) this.writes.delete(sessionId)
    }
  }

  /**
   * Flush all pending batches once. Retried failures keep their events and are
   * attempted again on the next tick with exponential backoff.
   */
  async flush(): Promise<void> {
    if (this.stopped) return
    if (this.flushingPromise !== undefined) return this.flushingPromise
    const promise = (async () => {
      this.flushing = true
      try {
        for (const [sessionId, session] of this.pending) {
          if (session.events.length === 0) continue
          if (Date.now() < (this.nextAttemptAt.get(sessionId) ?? 0)) continue
          const batch = session.events.slice(0, this.batchSize)
          try {
            await this.post(sessionId, session.cwd, batch)
            session.events.splice(0, batch.length)
            this.attempts.delete(sessionId)
            this.nextAttemptAt.delete(sessionId)
            await this.persist(sessionId)
            if (session.events.length === 0) this.pending.delete(sessionId)
          } catch (error) {
            const attempt = (this.attempts.get(sessionId) ?? 0) + 1
            this.attempts.set(sessionId, attempt)
            if (attempt > this.maxRetries) {
              this.warn(
                `giving up flushing session ${sessionId} after ${this.maxRetries} retries (${error instanceof Error ? error.message : String(error)}); events remain spooled on disk`,
              )
              this.nextAttemptAt.set(sessionId, Number.POSITIVE_INFINITY)
              continue
            }
            const delay = Math.min(60_000, 500 * 2 ** Math.min(attempt, 10))
            this.nextAttemptAt.set(sessionId, Date.now() + delay)
            this.warn(
              `flush for session ${sessionId} failed (${error instanceof Error ? error.message : String(error)}); retrying in ${delay}ms`,
            )
          }
        }
      } finally {
        this.flushing = false
      }
    })()
    this.flushingPromise = promise
    try {
      await promise
    } finally {
      if (this.flushingPromise === promise) this.flushingPromise = undefined
    }
  }

  /**
   * Final drain used at process exit: await any in-flight flush, then send
   * batches until every session is empty or the deadline expires, and finally
   * await the pending disk writes. Bounded so a hung hub cannot hold exit.
   */
  async drain(timeoutMsOrOptions?: number | { timeoutMs?: number; deadlineMs?: number }): Promise<void> {
    const timeoutMs =
      typeof timeoutMsOrOptions === 'number'
        ? timeoutMsOrOptions
        : (timeoutMsOrOptions?.timeoutMs ?? timeoutMsOrOptions?.deadlineMs ?? 1500)
    const deadline = Date.now() + Math.max(0, timeoutMs)

    // Await an in-flight (timer) flush instead of racing past it.
    if (this.flushingPromise !== undefined) {
      await Promise.race([this.flushingPromise, this.sleep(deadline - Date.now())])
    }

    const totalQueued = (): number => {
      let total = 0
      for (const session of this.pending.values()) total += session.events.length
      return total
    }

    while (Date.now() < deadline && totalQueued() > 0) {
      // Final drain ignores backoff: every pending session gets another chance.
      for (const sessionId of this.pending.keys()) this.nextAttemptAt.delete(sessionId)
      for (const sessionId of this.pending.keys()) this.attempts.delete(sessionId)
      const before = totalQueued()
      await Promise.race([this.flush(), this.sleep(Math.max(1, deadline - Date.now()))])
      // Await completion if flush is still running.
      if (this.flushingPromise !== undefined) {
        await Promise.race([this.flushingPromise, this.sleep(Math.max(1, deadline - Date.now()))])
      }
      if (totalQueued() === before) break
    }

    // Await pending disk writes (bounded by the remaining deadline).
    await this.awaitWrites(deadline)
    this.stop()
  }

  /** Alias for {@link drain}. */
  async settle(timeoutMsOrOptions?: number | { timeoutMs?: number; deadlineMs?: number }): Promise<void> {
    return this.drain(timeoutMsOrOptions)
  }

  /** Alias for {@link drain}. */
  async flushAll(timeoutMsOrOptions?: number | { timeoutMs?: number; deadlineMs?: number }): Promise<void> {
    return this.drain(timeoutMsOrOptions)
  }

  /** Alias for {@link drain}. */
  async finalFlush(timeoutMsOrOptions?: number | { timeoutMs?: number; deadlineMs?: number }): Promise<void> {
    return this.drain(timeoutMsOrOptions)
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
  }

  private async awaitWrites(deadline: number): Promise<void> {
    while (this.writes.size > 0 && Date.now() < deadline) {
      const writes = [...this.writes.values()]
      await Promise.race([Promise.all(writes).catch(() => undefined), this.sleep(Math.max(1, deadline - Date.now()))])
    }
  }

  private async post(sessionId: string, cwd: string | undefined, events: SpooledEvent[]): Promise<void> {
    const url = `${this.hubUrl}${HUB_PATH_PREFIX}/${encodeURIComponent(sessionId)}/events`
    const response = await this.fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ cwd, events }),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    })
    if (!response.ok) {
      throw new Error(`hub returned ${response.status} ${response.statusText}`)
    }
  }

  /** Number of events still queued (used by tests and diagnostics). */
  queued(sessionId: string): number {
    return this.pending.get(sessionId)?.events.length ?? 0
  }
}

/**
 * Build a spool from the runtime environment, or `undefined` when the hub is
 * not configured. Both `MULTICA_DSH_HUB_URL` and `MULTICA_DSH_HUB_TOKEN` must
 * be set; `DSH_SESSIONS_SPOOL_DIR` overrides the default spool location.
 */
export function sessionHubSpoolFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: Partial<SessionHubSpoolOptions> = {},
): SessionHubSpool | undefined {
  const hubUrl = env.MULTICA_DSH_HUB_URL
  const token = env.MULTICA_DSH_HUB_TOKEN
  if (!SessionHubSpool.isConfigured(hubUrl, token)) return undefined
  const dir = env.DSH_SESSIONS_SPOOL_DIR ?? join(env.HOME ?? '.', '.dsh', 'session-hub-spool')
  return new SessionHubSpool({
    hubUrl: hubUrl!,
    token: token!,
    dir,
    ...options,
  })
}
