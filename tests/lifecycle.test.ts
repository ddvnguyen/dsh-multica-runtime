import { describe, expect, it, vi } from 'vitest'
import {
  settleCancelled,
  SubagentContractError,
  waitForQuiescence,
  type CancellableAgent,
  type JobLifecycle,
  type LifecycleProgress,
  type QuiescenceOptions,
  type QuiescentAgent,
  type SubagentLifecycle,
} from '../src/lifecycle.js'

const OWNER = 'session-root'

/** A root agent whose session seq a test advances to simulate new rounds. */
interface FakeAgent {
  status: QuiescentAgent['status']
  session: { seq: number; id: string }
  whenIdle: ReturnType<typeof vi.fn<() => Promise<void>>>
}

function fakeAgent(): FakeAgent {
  return { status: 'idle', session: { seq: 0, id: OWNER }, whenIdle: vi.fn(() => Promise.resolve()) }
}

/** View the mutable fake through the loop's read-only contract. */
function view(agent: FakeAgent): QuiescentAgent {
  return agent as unknown as QuiescentAgent
}

function lifecycle(waitForChildren: NonNullable<SubagentLifecycle['waitForChildren']>): SubagentLifecycle {
  return { waitForChildren, drainDescendants: vi.fn(() => Promise.resolve()) }
}

interface TestJob {
  id: string
  kind: string
  label: string
  owner?: string
  status: string
  progress?: string
  detail?: string
}

function fakeJobs(initial: TestJob[]): JobLifecycle & {
  jobs: TestJob[]
  kill: ReturnType<typeof vi.fn<(id: string, caller?: string, reason?: string) => unknown>>
} {
  const jobs = [...initial]
  const kill = vi.fn((id: string) => {
    const target = jobs.find(job => job.id === id)
    if (target !== undefined) target.status = 'stopping'
  })
  return {
    jobs,
    kill,
    list: vi.fn((caller?: string) => jobs.filter(job => caller === undefined || job.owner === undefined || job.owner === caller)),
  }
}

function wait(
  subagents: SubagentLifecycle | undefined,
  agent: FakeAgent,
  options: QuiescenceOptions = {},
  jobs?: JobLifecycle,
  signal = new AbortController().signal,
) {
  return waitForQuiescence(subagents, jobs, view(agent), signal, options)
}

describe('waitForQuiescence', () => {
  it('returns after one idle check when the profile mounts no subagents or jobs', async () => {
    const agent = fakeAgent()
    await expect(wait(undefined, agent)).resolves.toBe('settled')
    expect(agent.whenIdle).toHaveBeenCalledTimes(1)
  })

  it('keeps waiting while settled children wake the parent for more rounds', async () => {
    const agent = fakeAgent()
    // Two children settle in turn; each wakes the parent, which appends events.
    let pending = 2
    const subagents = lifecycle(vi.fn(() => {
      if (pending === 0) return Promise.resolve(false)
      pending -= 1
      agent.session.seq += 1
      return Promise.resolve(true)
    }))

    await wait(subagents, agent)

    expect(subagents.waitForChildren).toHaveBeenCalledTimes(3)
    expect(agent.whenIdle).toHaveBeenCalledTimes(3)
  })

  it('loops again when the parent woke between idle and the child check', async () => {
    const agent = fakeAgent()
    let raced = false
    const subagents = lifecycle(vi.fn(() => {
      if (!raced) {
        // A child settled and its notification already appended to the parent.
        raced = true
        agent.session.seq += 1
      }
      return Promise.resolve(false)
    }))

    await wait(subagents, agent)

    expect(agent.whenIdle).toHaveBeenCalledTimes(2)
  })

  it('joins subagent tree work through the 0.2.2 waitForTreeWork name', async () => {
    const agent = fakeAgent()
    // Two children settle in turn; each wakes the parent, which appends events.
    let pending = 2
    const treeWork = vi.fn<() => Promise<boolean>>(() => {
      if (pending === 0) return Promise.resolve(false)
      pending -= 1
      agent.session.seq += 1
      return Promise.resolve(true)
    })
    const subagents: SubagentLifecycle = {
      waitForTreeWork: treeWork,
      drainDescendants: vi.fn(() => Promise.resolve()),
    }

    await expect(wait(subagents, agent)).resolves.toBe('settled')

    expect(treeWork).toHaveBeenCalledTimes(3)
    expect(agent.whenIdle).toHaveBeenCalledTimes(3)
  })

  it('does not report settled while an asynchronous tree wait is still running', async () => {
    const agent = fakeAgent()
    let markEntered!: () => void
    const entered = new Promise<void>((resolveEntered) => { markEntered = resolveEntered })
    let finishChild!: (value: boolean) => void
    const childWait = new Promise<boolean>((resolveChild) => { finishChild = resolveChild })
    let calls = 0
    const treeWork = vi.fn<() => Promise<boolean>>(() => {
      calls += 1
      if (calls > 1) return Promise.resolve(false)
      markEntered()
      return childWait
    })
    const subagents: SubagentLifecycle = {
      waitForTreeWork: treeWork,
      drainDescendants: vi.fn(() => Promise.resolve()),
    }
    let settled = false
    const run = wait(subagents, agent).then((value) => {
      settled = true
      return value
    })

    await entered
    expect(settled).toBe(false)
    finishChild(true)

    await expect(run).resolves.toBe('settled')
    expect(treeWork).toHaveBeenCalledTimes(2)
    expect(agent.whenIdle).toHaveBeenCalledTimes(2)
  })

  it('propagates an asynchronous tree-wait failure instead of reporting settled', async () => {
    const agent = fakeAgent()
    const failure = new Error('tree wait failed')
    const subagents: SubagentLifecycle = {
      waitForTreeWork: vi.fn(() => Promise.reject(failure)),
      drainDescendants: vi.fn(() => Promise.resolve()),
    }

    await expect(wait(subagents, agent)).rejects.toBe(failure)
  })

  it('fails clearly when a mounted service exposes neither child wait', async () => {
    const agent = fakeAgent()
    const subagents: SubagentLifecycle = { drainDescendants: vi.fn(() => Promise.resolve()) }

    // Settling here would emit the result while descendants may still run, so
    // an unknown mounted interface must reject instead of losing that work.
    await expect(wait(subagents, agent))
      .rejects.toBeInstanceOf(SubagentContractError)
    await expect(wait(subagents, agent))
      .rejects.toThrow(/neither waitForTreeWork .* nor waitForChildren/)
  })

  it('stops waiting on children once the task is cancelled', async () => {
    const agent = fakeAgent()
    const cancel = new AbortController()
    // A child that never settles on its own.
    const subagents = lifecycle(vi.fn(() => new Promise<boolean>(() => {})))

    const done = wait(subagents, agent, {}, undefined, cancel.signal)
    cancel.abort()

    await expect(done).resolves.toBe('cancelled')
  })

  it('does not join a round a late child wakes after cancellation', async () => {
    const agent = fakeAgent()
    const cancel = new AbortController()
    let markEntered!: () => void
    const entered = new Promise<void>((resolveEntered) => { markEntered = resolveEntered })
    let settleChildren!: (value: boolean) => void
    const childWait = new Promise<boolean>((resolveChildren) => { settleChildren = resolveChildren })
    const subagents = lifecycle(vi.fn(() => {
      markEntered()
      return childWait
    }))

    const done = wait(subagents, agent, {}, undefined, cancel.signal)
    await entered
    const idleCallsBeforeCancel = agent.whenIdle.mock.calls.length
    // The late child wakes the parent: from here on whenIdle() would follow the new round.
    agent.status = 'running'
    agent.whenIdle.mockImplementation(() => new Promise<void>(() => {}))
    cancel.abort()
    settleChildren(true)

    await expect(done).resolves.toBe('cancelled')
    expect(agent.whenIdle).toHaveBeenCalledTimes(idleCallsBeforeCancel)
  })

  it('waits while an owned background job is live and settles after it completes', async () => {
    const agent = fakeAgent()
    const registry = fakeJobs([{ id: 'bash-1', kind: 'bash', label: 'npm test', owner: OWNER, status: 'running' }])
    const progress: LifecycleProgress[] = []
    const done = wait(undefined, agent, {
      jobTimeoutMs: 5_000,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 1_000,
      onProgress: event => progress.push(event),
    }, registry)

    await new Promise(resolve => setTimeout(resolve, 25))
    // The still-running job keeps the wait open past its idle check.
    registry.jobs[0]!.status = 'completed'
    // A settled job wakes the parent for another round.
    agent.session.seq += 1

    await expect(done).resolves.toBe('settled')
    expect(registry.kill).not.toHaveBeenCalled()
    const phases = progress.filter(event => event.source === 'jobs').map(event => event.phase)
    expect(phases).toContain('started')
    expect(phases).toContain('waiting')
    expect(phases).toContain('settled')
  })

  it('gives a job settlement grace so a completion wake-up round is not missed', async () => {
    const agent = fakeAgent()
    const registry = fakeJobs([{ id: 'bash-1', kind: 'bash', label: 'fast', owner: OWNER, status: 'running' }])
    let woke = false
    let markWakeStarted!: () => void
    const wakeStarted = new Promise<void>((resolve) => { markWakeStarted = resolve })
    let roundRan = false
    agent.whenIdle.mockImplementation(() => {
      if (!woke || roundRan) return Promise.resolve()
      roundRan = true
      agent.status = 'running'
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          agent.status = 'idle'
          agent.session.seq += 1
          resolve()
        }, 20)
      })
    })
    const done = wait(undefined, agent, {
      jobTimeoutMs: 1_000,
      pollIntervalMs: 5,
      settleGraceMs: 40,
      heartbeatIntervalMs: 1_000,
    }, registry)

    await new Promise(resolve => setTimeout(resolve, 15))
    registry.jobs[0]!.status = 'completed'
    // The completion notification wakes the root a few ms after settlement.
    setTimeout(() => {
      woke = true
      markWakeStarted()
    }, 10)

    await expect(done).resolves.toBe('settled')
    expect(woke).toBe(true)
    await wakeStarted
    expect(agent.session.seq).toBe(1)
  })

  it('ignores unowned jobs and jobs owned by another session', async () => {
    const agent = fakeAgent()
    const registry = fakeJobs([
      { id: 'bash-unowned', kind: 'bash', label: 'other', status: 'running' },
      { id: 'bash-foreign', kind: 'bash', label: 'other', owner: 'session-other', status: 'running' },
    ])

    await expect(wait(undefined, agent, { jobTimeoutMs: 5_000 }, registry)).resolves.toBe('settled')
    expect(registry.kill).not.toHaveBeenCalled()
  })

  it('stops live owned jobs at the bounded limit and reports what it stopped', async () => {
    const agent = fakeAgent()
    const registry = fakeJobs([{ id: 'bash-1', kind: 'bash', label: 'sleep 999', owner: OWNER, status: 'running' }])
    const progress: LifecycleProgress[] = []
    const stopped = vi.fn()
    const errors = vi.fn()

    await expect(wait(undefined, agent, {
      jobTimeoutMs: 20,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 1_000,
      onProgress: event => progress.push(event),
      onBackgroundTimeout: stopped,
      onError: errors,
    }, registry)).resolves.toBe('settled')

    expect(registry.kill).toHaveBeenCalledWith('bash-1', OWNER, expect.stringContaining('limit'))
    expect(stopped).toHaveBeenCalledTimes(1)
    expect(stopped.mock.calls[0]![0]).toEqual([expect.objectContaining({ id: 'bash-1', label: 'sleep 999' })])
    expect(errors).not.toHaveBeenCalled()
    const phases = progress.map(event => event.phase)
    expect(phases).toContain('stopped')
    expect(phases).toContain('timeout')
    expect(progress.find(event => event.phase === 'timeout')?.detail).toContain('bash-1')
  })

  it('keeps waiting and reports progress when one job cannot be stopped at timeout', async () => {
    const agent = fakeAgent()
    const registry = fakeJobs([{ id: 'bash-1', kind: 'bash', label: 'stuck', owner: OWNER, status: 'running' }])
    registry.kill.mockImplementation(() => {
      throw new Error('kill refused')
    })
    const errors = vi.fn()
    const stopped = vi.fn()

    await expect(wait(undefined, agent, {
      jobTimeoutMs: 10,
      pollIntervalMs: 2,
      onError: errors,
      onBackgroundTimeout: stopped,
    }, registry)).resolves.toBe('settled')

    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ message: 'kill refused' }))
    expect(stopped).toHaveBeenCalledWith([])
  })

  it('emits a heartbeat while waiting on a live job', async () => {
    const agent = fakeAgent()
    const registry = fakeJobs([{ id: 'bash-1', kind: 'bash', label: 'wait', owner: OWNER, status: 'running' }])
    const progress: LifecycleProgress[] = []
    const done = wait(undefined, agent, {
      jobTimeoutMs: 1_000,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 10,
      onProgress: event => progress.push(event),
    }, registry)

    await new Promise(resolve => setTimeout(resolve, 35))
    registry.jobs[0]!.status = 'killed'
    agent.session.seq += 1
    await expect(done).resolves.toBe('settled')

    expect(progress.some(event => event.phase === 'heartbeat' && event.source === 'quiescence')).toBe(true)
  })

  it('emits a heartbeat while a subagent wait is blocked', async () => {
    const agent = fakeAgent()
    let finishChild!: (value: boolean) => void
    const childWait = new Promise<boolean>((resolve) => { finishChild = resolve })
    const subagents: SubagentLifecycle = {
      waitForTreeWork: vi.fn(() => childWait),
      drainDescendants: vi.fn(() => Promise.resolve()),
    }
    const progress: LifecycleProgress[] = []
    const done = wait(subagents, agent, {
      heartbeatIntervalMs: 10,
      onProgress: event => progress.push(event),
    })

    await new Promise(resolve => setTimeout(resolve, 30))
    finishChild(false)

    await expect(done).resolves.toBe('settled')
    expect(progress.some(event => event.phase === 'heartbeat' && event.detail === 'waiting for subagent work')).toBe(true)
  })
})

describe('settleCancelled', () => {
  function cancellable(): FakeAgent & { cancel: ReturnType<typeof vi.fn> } {
    return { ...fakeAgent(), cancel: vi.fn() }
  }

  it('drains descendants before the final cancel so no child can wake the root again', async () => {
    const agent = cancellable()
    const order: string[] = []
    agent.cancel.mockImplementation(() => { order.push('cancel') })
    agent.whenIdle.mockImplementation(() => {
      order.push('idle')
      return Promise.resolve()
    })
    const subagents: SubagentLifecycle = {
      waitForChildren: vi.fn(() => Promise.resolve(false)),
      drainDescendants: vi.fn(() => {
        order.push('drain')
        return Promise.resolve()
      }),
    }

    await settleCancelled(subagents, undefined, agent as unknown as CancellableAgent, () => {})

    expect(order).toEqual(['cancel', 'drain', 'cancel', 'idle'])
  })

  it('stops live owned jobs before draining descendants', async () => {
    const agent = cancellable()
    const order: string[] = []
    const registry = fakeJobs([{ id: 'bash-1', kind: 'bash', label: 'sleep', owner: OWNER, status: 'running' }])
    registry.kill.mockImplementation((id: string) => {
      order.push(`kill:${id}`)
      registry.jobs[0]!.status = 'stopping'
    })
    const progress: LifecycleProgress[] = []
    const subagents: SubagentLifecycle = {
      waitForTreeWork: vi.fn(() => Promise.resolve(false)),
      drainDescendants: vi.fn(() => {
        order.push('drain')
        return Promise.resolve()
      }),
    }

    await settleCancelled(subagents, registry, agent as unknown as CancellableAgent, () => {}, event => progress.push(event))

    expect(order).toEqual(['kill:bash-1', 'drain'])
    expect(progress).toEqual([expect.objectContaining({ source: 'jobs', phase: 'stopped', id: 'bash-1' })])
  })

  it('cancels again until a round that started during the drain is idle', async () => {
    const agent = cancellable()
    // A late child round is running when the drain finishes; one cancel stops it.
    agent.status = 'running'
    agent.whenIdle.mockImplementation(() => Promise.resolve())
    let cancels = 0
    agent.cancel.mockImplementation(() => {
      cancels += 1
      if (cancels === 3) agent.status = 'idle'
    })

    await settleCancelled(undefined, undefined, agent as unknown as CancellableAgent, () => {})

    expect(cancels).toBe(3)
    expect(agent.status).toBe('idle')
  })

  it('still converges the root when the drain fails', async () => {
    const agent = cancellable()
    const onDrainError = vi.fn()
    const failure = new Error('drain failed')
    const subagents: SubagentLifecycle = {
      waitForChildren: vi.fn(() => Promise.resolve(false)),
      drainDescendants: vi.fn(() => Promise.reject(failure)),
    }

    await settleCancelled(subagents, undefined, agent as unknown as CancellableAgent, onDrainError)

    expect(onDrainError).toHaveBeenCalledWith(failure)
    expect(agent.whenIdle).toHaveBeenCalled()
  })

  it('reports a job kill failure and still converges the root', async () => {
    const agent = cancellable()
    const registry = fakeJobs([{ id: 'bash-1', kind: 'bash', label: 'stuck', owner: OWNER, status: 'running' }])
    registry.kill.mockImplementation(() => {
      throw new Error('kill refused')
    })
    const onError = vi.fn()

    await settleCancelled(undefined, registry, agent as unknown as CancellableAgent, onError)

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'kill refused' }))
    expect(agent.whenIdle).toHaveBeenCalled()
  })
})
