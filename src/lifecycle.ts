import type { Agent } from '@deepseek-ai/dsh-agent'

/** The slice of DSH's optional `subagents` service this bridge drives. */
export interface SubagentLifecycle {
  /**
   * DSH 0.2.2+: resolves true when subagent-tree work was joined and the host
   * must recheck the root. Same contract as {@link waitForChildren}, renamed.
   */
  waitForTreeWork?(root: Agent): Promise<boolean>
  /** DSH 0.2.1: resolves true when a child settled and may have woken the parent for another round. */
  waitForChildren?(parent: Agent): Promise<boolean>
  /** Interrupt and settle every managed descendant of the given roots. */
  drainDescendants(parents: readonly Agent[]): Promise<void>
}

/** One job projection from DSH's `ctx.jobs` registry. */
export interface JobLifecycleView {
  readonly id: string
  readonly kind: string
  readonly label: string
  /** Owning session; absent for an unowned job, which no run owns. */
  readonly owner?: string
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed' | string
  readonly progress?: string
  readonly detail?: string
}

/** The slice of DSH's optional `jobs` service this bridge drives. */
export interface JobLifecycle {
  /** Caller-owned jobs plus unowned jobs; the bridge keeps only its own session's. */
  list(caller?: string): readonly JobLifecycleView[]
  /** Request cancellation of one owned job; the registry keeps it `stopping` until it settles. */
  kill?(id: string, caller?: string, reason?: string): unknown
}

/** A lifecycle observation the bridge turns into a protocol `progress` frame. */
export interface LifecycleProgress {
  readonly source: 'jobs' | 'subagents' | 'quiescence'
  readonly phase: 'waiting' | 'started' | 'updated' | 'settled' | 'stopped' | 'heartbeat' | 'timeout'
  readonly id?: string
  readonly kind?: string
  readonly label?: string
  readonly status?: string
  readonly detail?: string
  readonly active?: number
}

/** Optional knobs for {@link waitForQuiescence}; all have production defaults. */
export interface QuiescenceOptions {
  /**
   * How long live owned jobs may hold the run open after the root yields.
   * 0 disables the bound. Defaults to one hour.
   */
  jobTimeoutMs?: number
  /** How often the job registry is polled while waiting. Defaults to 1s. */
  pollIntervalMs?: number
  /** How often a heartbeat progress event is emitted while background work is pending. Defaults to 15s. */
  heartbeatIntervalMs?: number
  /**
   * After a job settles, how long the root must stay idle before the bridge
   * trusts that no completion wake-up is still on its way. Closes the race
   * where the poll observes settlement just before the owning agent starts
   * the woken round. Defaults to min(poll, 250ms).
   */
  settleGraceMs?: number
  /** Receives progress events for protocol frames. */
  onProgress?: (event: LifecycleProgress) => void
  /** Called with each live job the timeout stopped, before the wait settles. */
  onBackgroundTimeout?: (jobs: readonly JobLifecycleView[]) => void
  /** Reports a job-control failure without ending the wait. */
  onError?: (error: unknown) => void
  /** Injectable clock for tests. */
  now?: () => number
}

export const DEFAULT_JOB_WAIT_TIMEOUT_MS = 60 * 60_000
export const DEFAULT_JOB_POLL_INTERVAL_MS = 1_000
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000

export function isLiveJob(job: Pick<JobLifecycleView, 'status'>): boolean {
  return job.status === 'running' || job.status === 'stopping'
}

/**
 * Join the root's subagent work across the service names the supported DSH
 * range admits.
 *
 * 0.2.2-rc.3 renamed `SubagentRuntime.waitForChildren(parent)` to
 * `waitForTreeWork(root)` and kept the contract: both return true when work was
 * joined so the host rechecks root completion. The name is the only difference,
 * so a pinned name turns the other version into a `TypeError` at this call and
 * fails every run at finalization instead of starting.
 *
 * A profile that mounts no service tracks no child work, so `undefined` is a
 * definite answer. A mounted service exposing neither name is not: settling
 * then would emit the result while descendants still run, silently losing
 * their output, so the wait fails with the contract error instead. That names
 * the release drift for the next reader instead of repeating this bug.
 * @param subagents - DSH's subagent service, absent when the profile mounts none.
 * @param agent - the task's root agent.
 * @returns whether subagent work was joined.
 * @throws {SubagentContractError} when a mounted service has neither known wait.
 */
function joinSubagentWork(subagents: SubagentLifecycle | undefined, agent: Agent): Promise<boolean> {
  if (subagents === undefined) return Promise.resolve(false)
  if (typeof subagents.waitForTreeWork === 'function') return subagents.waitForTreeWork(agent)
  if (typeof subagents.waitForChildren === 'function') return subagents.waitForChildren(agent)
  throw new SubagentContractError(
    'DSH subagents service exposes neither waitForTreeWork (0.2.2+) nor waitForChildren (0.2.1); '
    + 'refusing to report the run settled while descendants may still be running',
  )
}

/** A mounted subagents service does not implement either wait this bridge drives. */
export class SubagentContractError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SubagentContractError'
  }
}

/** The agent surface the quiescence loop reads. */
export type QuiescentAgent = Pick<Agent, 'whenIdle' | 'status'> & { readonly session: Pick<Agent['session'], 'seq'> & { readonly id: unknown } }

/** The agent surface the cancel path drives. */
export type CancellableAgent = QuiescentAgent & Pick<Agent, 'cancel'>

const ABORTED = Symbol('aborted')

/** Race one promise against cancellation without leaking a timer. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) return Promise.resolve(ABORTED)
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      cleanup()
      resolve(ABORTED)
    }
    const cleanup = (): void => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        cleanup()
        if (!signal.aborted) resolve(value)
      },
      (error: unknown) => {
        cleanup()
        if (!signal.aborted) reject(error)
      },
    )
  })
}

/**
 * Run `work` while emitting a heartbeat every `intervalMs` until it settles or
 * `signal` aborts. A timer is never left behind on abort.
 */
function withHeartbeat<T>(
  work: Promise<T>,
  signal: AbortSignal,
  intervalMs: number,
  beat: () => void,
): Promise<T | typeof ABORTED> {
  if (signal.aborted) return Promise.resolve(ABORTED)
  return new Promise((resolve, reject) => {
    let done = false
    const timer = intervalMs > 0
      ? globalThis.setInterval(() => {
          if (!done) beat()
        }, intervalMs)
      : undefined
    const finish = (): void => {
      done = true
      if (timer !== undefined) globalThis.clearInterval(timer)
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      finish()
      resolve(ABORTED)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        if (done) return
        finish()
        resolve(value)
      },
      (error: unknown) => {
        if (done) return
        finish()
        reject(error)
      },
    )
  })
}

function delay(ms: number, signal: AbortSignal): Promise<'tick' | typeof ABORTED> {
  if (signal.aborted) return Promise.resolve(ABORTED)
  if (ms <= 0) return Promise.resolve('tick')
  return new Promise((resolve) => {
    const onAbort = (): void => {
      globalThis.clearTimeout(timer)
      resolve(ABORTED)
    }
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve('tick')
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function ownedJobs(jobs: JobLifecycle | undefined, owner: string): JobLifecycleView[] {
  if (jobs === undefined) return []
  try {
    return jobs.list(owner).filter(job => job.owner === owner)
  } catch {
    return []
  }
}

/** Live jobs owned by one session: `running` or `stopping`. */
export function liveOwnedJobs(jobs: JobLifecycle | undefined, owner: string): JobLifecycleView[] {
  return ownedJobs(jobs, owner).filter(isLiveJob)
}

/** A short one-line description of a job for progress frames and notices. */
export function describeJob(job: Pick<JobLifecycleView, 'id' | 'kind' | 'label'>): string {
  const label = job.label.trim().split('\n')[0] ?? ''
  const bounded = label.length > 80 ? `${label.slice(0, 79)}…` : label
  return `${job.kind} ${job.id}${bounded === '' ? '' : ` (${bounded})`}`
}

/**
 * Stop every live job owned by the agent's session. Used by cancel and by the
 * background wait timeout; failures are reported through `onError` so one
 * unkillable job never prevents the rest from being stopped.
 * @returns the jobs whose stop was requested.
 */
export function stopOwnedJobs(
  jobs: JobLifecycle | undefined,
  owner: string,
  reason: string,
  onError: (error: unknown) => void,
  onProgress?: (event: LifecycleProgress) => void,
): JobLifecycleView[] {
  const stopped: JobLifecycleView[] = []
  for (const job of liveOwnedJobs(jobs, owner)) {
    try {
      if (jobs?.kill === undefined) throw new Error('DSH jobs service exposes no kill()')
      jobs.kill(job.id, owner, reason)
      stopped.push(job)
      onProgress?.({ source: 'jobs', phase: 'stopped', id: job.id, kind: job.kind, label: job.label, status: 'stopping', detail: reason })
    } catch (error: unknown) {
      onError(error)
    }
  }
  return stopped
}

/**
 * Wait until the root agent, its subagents, and its owned background jobs are
 * quiescent.
 *
 * DSH 0.2 uses an activation model: a finished child or background job
 * notifies the parent, which then runs another round. A single `whenIdle()`
 * would emit the result before those rounds — and the handle disposal right
 * after cancels every still-live job as `teardown` — so loop until the root
 * stays idle across both a child check and a job check with no new session
 * events.
 *
 * Live owned jobs (`running`/`stopping`) may hold the run open up to
 * `jobTimeoutMs`; past that bound the wait stops them with an explicit reason
 * and reports what it stopped instead of holding the task forever. Progress
 * events (job start/update/settle/stop and heartbeats while background work is
 * pending) keep the Multica daemon's idle watchdog from mistaking a busy wait
 * for a hung run.
 *
 * Cancellation returns immediately without waiting on the agent again: a
 * child or job settling right after the cancel can wake the parent for a fresh
 * round that `whenIdle()` would follow. The caller must then run
 * {@link settleCancelled}, which stops descendants and jobs before converging
 * the root.
 * @param subagents - DSH's subagent service, absent when the profile mounts none.
 * @param jobs - DSH's job registry, absent when the profile mounts none.
 * @param agent - the task's root agent.
 * @param signal - aborted when Multica cancels the task.
 * @param options - timeout, polling, heartbeat and progress hooks.
 * @returns `'cancelled'` when the signal aborted, `'settled'` otherwise.
 */
export async function waitForQuiescence(
  subagents: SubagentLifecycle | undefined,
  jobs: JobLifecycle | undefined,
  agent: QuiescentAgent,
  signal: AbortSignal,
  options: QuiescenceOptions = {},
): Promise<'settled' | 'cancelled'> {
  const timeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_WAIT_TIMEOUT_MS
  const pollMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_JOB_POLL_INTERVAL_MS)
  const heartbeatMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
  const settleGraceMs = options.settleGraceMs ?? Math.max(10, Math.min(pollMs, 250))
  const now = options.now ?? Date.now
  const announce = (event: LifecycleProgress): void => options.onProgress?.(event)
  const owner = String(agent.session.id)

  const seen = new Map<string, JobLifecycleView>()
  let jobDeadline: number | undefined
  let waitingAnnounced = false
  let lastHeartbeat = 0
  let graceUntil: number | undefined

  /**
   * Diff the registry against the last observation and emit job events.
   * `changed` is true whenever a job was registered, moved state, or left the
   * list during this call, so the caller can apply the wake-up grace.
   */
  const syncJobs = (emitEvents: boolean): { live: JobLifecycleView[]; changed: boolean } => {
    if (jobs === undefined) return { live: [], changed: false }
    const listed = ownedJobs(jobs, owner)
    const present = new Set<string>()
    let changed = false
    for (const job of listed) {
      present.add(job.id)
      const previous = seen.get(job.id)
      // Snapshot the projection: a registry may hand back live objects, and a
      // mutation in place must still read as a state change next poll.
      seen.set(job.id, { ...job })
      if (previous === undefined) {
        changed = true
        if (emitEvents) {
          if (isLiveJob(job)) {
            announce({ source: 'jobs', phase: 'started', id: job.id, kind: job.kind, label: job.label, status: job.status })
          } else {
            announce({ source: 'jobs', phase: 'settled', id: job.id, kind: job.kind, label: job.label, status: job.status })
          }
        }
        continue
      }
      if (previous.status === job.status && previous.progress === job.progress) continue
      changed = true
      if (!emitEvents) continue
      if (!isLiveJob(job)) {
        announce({ source: 'jobs', phase: 'settled', id: job.id, kind: job.kind, label: job.label, status: job.status })
      } else {
        announce({
          source: 'jobs',
          phase: 'updated',
          id: job.id,
          kind: job.kind,
          label: job.label,
          status: job.status,
          ...job.progress === undefined ? {} : { detail: job.progress },
        })
      }
    }
    for (const [id, job] of seen) {
      if (present.has(id)) continue
      changed = true
      seen.delete(id)
      if (emitEvents) {
        announce({ source: 'jobs', phase: 'settled', id, kind: job.kind, label: job.label, status: job.status })
      }
    }
    return { live: listed.filter(isLiveJob), changed }
  }

  while (true) {
    const idle = await unlessAborted(agent.whenIdle(), signal)
    if (idle === ABORTED) return 'cancelled'
    const idleSeq = agent.session.seq
    // Child settlement can wake the parent before the child wait observes it.
    // A long join is background work too, so beat while it runs.
    const children = await withHeartbeat(
      joinSubagentWork(subagents, agent as Agent),
      signal,
      heartbeatMs,
      () => {
        announce({
          source: 'quiescence',
          phase: 'heartbeat',
          active: liveOwnedJobs(jobs, owner).length,
          detail: 'waiting for subagent work',
        })
      },
    )
    if (children === ABORTED) return 'cancelled'

    const synced = syncJobs(true)
    const liveJobs = synced.live
    if (liveJobs.length > 0) {
      graceUntil = undefined
      if (!waitingAnnounced) {
        waitingAnnounced = true
        lastHeartbeat = now()
        if (timeoutMs > 0 && jobDeadline === undefined) jobDeadline = now() + timeoutMs
        announce({
          source: 'jobs',
          phase: 'waiting',
          active: liveJobs.length,
          detail: liveJobs.map(describeJob).join('; '),
        })
      }
      if (timeoutMs > 0 && jobDeadline !== undefined && now() >= jobDeadline) {
        const limitMs = timeoutMs
        const stopped = stopOwnedJobs(jobs, owner, 'Multica background wait limit reached', (error) => {
          options.onError?.(error)
        }, announce)
        announce({
          source: 'jobs',
          phase: 'timeout',
          active: stopped.length,
          detail: `background wait limit ${Math.round(limitMs / 1000)}s reached; stopped ${stopped.map(describeJob).join('; ')}`,
        })
        options.onBackgroundTimeout?.(stopped)
        return 'settled'
      }
      const remaining = timeoutMs > 0 && jobDeadline !== undefined ? jobDeadline - now() : Infinity
      const tick = Math.max(1, Math.min(pollMs, heartbeatMs > 0 ? heartbeatMs : pollMs, Number.isFinite(remaining) ? Math.max(1, remaining) : Infinity))
      const waited = await delay(tick, signal)
      if (waited === ABORTED) return 'cancelled'
      const still = syncJobs(true)
      if (still.live.length > 0 && heartbeatMs > 0 && now() - lastHeartbeat >= heartbeatMs) {
        lastHeartbeat = now()
        announce({
          source: 'quiescence',
          phase: 'heartbeat',
          active: still.live.length,
          detail: 'waiting for background jobs',
        })
      }
      if (still.live.length === 0) {
        // Episode over; a fresh job round gets its own bounded wait. If the
        // last poll saw it settle, hold the wake-up grace before settling.
        waitingAnnounced = false
        jobDeadline = undefined
        if (still.changed) graceUntil = now() + settleGraceMs
      }
      continue
    }
    waitingAnnounced = false
    jobDeadline = undefined
    if (synced.changed || graceUntil !== undefined) {
      // A job settlement may be about to wake the root for another round.
      // Give the wake-up a beat to land instead of settling one poll early.
      if (graceUntil === undefined) graceUntil = now() + settleGraceMs
      if (agent.status !== 'idle' || agent.session.seq !== idleSeq) {
        graceUntil = undefined
      } else if (now() < graceUntil) {
        const waited = await delay(Math.max(1, Math.min(graceUntil - now(), pollMs)), signal)
        if (waited === ABORTED) return 'cancelled'
        continue
      } else {
        graceUntil = undefined
      }
    }
    if (!children && agent.status === 'idle' && agent.session.seq === idleSeq) return 'settled'
  }
}

/**
 * Converge a cancelled root agent without joining child-woken rounds.
 *
 * Live owned jobs are stopped first so none can deliver another completion
 * wake-up, then descendants are drained, then the root is cancelled until it
 * is idle. `cancel()` clears queued work and aborts the active activity, so
 * input a child delivered before the drain is discarded instead of starting a
 * new model round. Any job still `stopping` when this returns is awaited by
 * the registry's owner disposal in the caller.
 * @param subagents - DSH's subagent service, absent when the profile mounts none.
 * @param jobs - DSH's job registry, absent when the profile mounts none.
 * @param agent - the task's root agent.
 * @param onError - reports a job-stop or drain failure; convergence continues regardless.
 * @param onProgress - receives `stopped` events for killed jobs.
 */
export async function settleCancelled(
  subagents: SubagentLifecycle | undefined,
  jobs: JobLifecycle | undefined,
  agent: CancellableAgent,
  onError: (error: unknown) => void,
  onProgress?: (event: LifecycleProgress) => void,
): Promise<void> {
  agent.cancel({ kind: 'user' })
  const owner = String(agent.session.id)
  stopOwnedJobs(jobs, owner, 'task cancelled', onError, onProgress)
  try {
    await subagents?.drainDescendants([agent as Agent])
  } catch (error: unknown) {
    onError(error)
  }
  do {
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
  } while (agent.status !== 'idle')
}
