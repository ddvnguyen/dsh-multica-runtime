// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionHubSpool, sessionHubSpoolFromEnv, type SpooledEvent } from '../src/spool.js'

const TEST_ROOT = process.env.MULTICA_TEST_TMP ?? tmpdir()
let dir: string

function event(seq: number, type = 'assistant/message'): SessionEvent {
  return { type, seq, data: { message: { role: 'assistant', content: [{ type: 'text', text: `t${seq}` }] } } } as unknown as SessionEvent
}

interface Request {
  url: string
  headers: Record<string, string>
  body: { cwd?: string; events: SpooledEvent[] }
}

function fakeFetch(responses: Array<{ status: number }>): { fn: typeof globalThis.fetch; requests: Request[] } {
  const requests: Request[] = []
  let call = 0
  const fn = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Request['body']
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[key] = value
    requests.push({ url: String(url), headers, body })
    const status = responses[Math.min(call++, responses.length - 1)].status
    return { ok: status >= 200 && status < 300, status, statusText: status === 200 ? 'OK' : 'ERR' } as Response
  }) as unknown as typeof globalThis.fetch
  return { fn, requests }
}

beforeEach(async () => {
  dir = await mkdtemp(join(TEST_ROOT, 'spool-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('session hub spool (M-966)', () => {
  it('is configured only with both url and token', () => {
    expect(SessionHubSpool.isConfigured('http://dsh', 'tok')).toBe(true)
    expect(SessionHubSpool.isConfigured('http://dsh', '')).toBe(false)
    expect(SessionHubSpool.isConfigured('', 'tok')).toBe(false)
    expect(sessionHubSpoolFromEnv({ MULTICA_DSH_HUB_URL: 'http://dsh', MULTICA_DSH_HUB_TOKEN: 'tok', HOME: dir })).toBeDefined()
    expect(sessionHubSpoolFromEnv({ MULTICA_DSH_HUB_URL: 'http://dsh', HOME: dir })).toBeUndefined()
  })

  it('dedupes by session seq and drops unsafe ids', async () => {
    const warn = vi.fn()
    const spool = new SessionHubSpool({ hubUrl: 'http://dsh', token: 'tok', dir, warn })
    spool.record('sess-1', '/work', event(1))
    spool.record('sess-1', '/work', event(1)) // duplicate
    spool.record('sess-1', '/work', event(0), event(1)) // already covered history
    spool.record('sess-1', '/work', event(2))
    spool.record('../escape', '/work', event(3))
    expect(spool.queued('sess-1')).toBe(2)
    expect(spool.queued('../escape')).toBe(0)
    expect(warn).toHaveBeenCalledOnce()
    // Let the fire-and-forget disk write settle before the fixture is removed.
    await new Promise(resolve => setTimeout(resolve, 50))
  })

  it('posts an authenticated batch with the expected contract', async () => {
    const { fn, requests } = fakeFetch([{ status: 200 }])
    const spool = new SessionHubSpool({ hubUrl: 'http://dsh/', token: 'tok', dir, fetch: fn, batchSize: 2 })
    spool.record('sess-1', '/work', event(1))
    spool.record('sess-1', '/work', event(2))
    await spool.flush()
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('http://dsh/multica/session-hub/sessions/sess-1/events')
    expect(requests[0].headers.authorization).toBe('Bearer tok')
    expect(requests[0].body.cwd).toBe('/work')
    expect(requests[0].body.events.map(e => e.seq)).toEqual([1, 2])
    expect(spool.queued('sess-1')).toBe(0)
  })

  it('keeps the surface fields the hub needs to append message events', async () => {
    const { fn, requests } = fakeFetch([{ status: 200 }])
    const spool = new SessionHubSpool({ hubUrl: 'http://dsh', token: 'tok', dir, fetch: fn })
    spool.record('sess-1', '/work', { ...event(1), surfaceOp: 'append', sourceEventSeqs: [0] } as unknown as SessionEvent)
    await spool.flush()
    expect(requests[0]!.body.events[0]).toMatchObject({ surfaceOp: 'append', sourceEventSeqs: [0] })
  })

  it('retries failed batches and clears them after success', async () => {
    const { fn, requests } = fakeFetch([{ status: 503 }, { status: 200 }])
    const spool = new SessionHubSpool({ hubUrl: 'http://dsh', token: 'tok', dir, fetch: fn })
    spool.record('sess-1', '/work', event(1))
    await spool.flush()
    expect(spool.queued('sess-1')).toBe(1) // failure keeps events
    // Force the backoff deadline past for the retry.
    ;(spool as unknown as { nextAttemptAt: Map<string, number> }).nextAttemptAt.set('sess-1', 0)
    await spool.flush()
    expect(spool.queued('sess-1')).toBe(0)
    expect(requests).toHaveLength(2)
  })

  it('persists pending events atomically and recovers them on load', async () => {
    const spool = new SessionHubSpool({ hubUrl: 'http://dsh', token: 'tok', dir })
    spool.record('sess-9', '/work', event(7))
    // Wait for the fire-and-forget disk write to settle.
    await new Promise(resolve => setTimeout(resolve, 50))
    const raw = await readFile(join(dir, 'sess-9.json'), 'utf8')
    expect(JSON.parse(raw).events[0].seq).toBe(7)

    const revived = new SessionHubSpool({ hubUrl: 'http://dsh', token: 'tok', dir })
    await revived.load()
    expect(revived.queued('sess-9')).toBe(1)
  })

  it('ignores corrupt spool files without throwing', async () => {
    await writeFile(join(dir, 'bad.json'), '{not-json')
    const warn = vi.fn()
    const spool = new SessionHubSpool({ hubUrl: 'http://dsh', token: 'tok', dir, warn })
    await expect(spool.load()).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledOnce()
  })


  it('drain sends every batch until the session is empty', async () => {
    const { fn, requests } = fakeFetch([{ status: 200 }, { status: 200 }])
    const spool = new SessionHubSpool({ hubUrl: 'http://dsh', token: 'tok', dir, fetch: fn, batchSize: 2 })
    for (let i = 1; i <= 4; i++) spool.record('sess-1', '/work', event(i))
    await spool.drain(1000)
    expect(spool.queued('sess-1')).toBe(0)
    expect(requests).toHaveLength(2)
  })

  it('drain awaits an in-flight flush instead of racing past it', async () => {
    let resolveFetch: ((value: Response) => void) | undefined
    const fetchFn = vi.fn(async () => new Promise<Response>(resolve => { resolveFetch = resolve }))
    const spool = new SessionHubSpool({ hubUrl: 'http://dsh', token: 'tok', dir, fetch: fetchFn as unknown as typeof globalThis.fetch, batchSize: 2 })
    spool.record('sess-1', '/work', event(1))
    spool.record('sess-1', '/work', event(2))
    const inFlight = spool.flush()
    setTimeout(() => resolveFetch?.({ ok: true, status: 200, statusText: 'OK' } as Response), 20)
    await spool.drain(1000)
    await inFlight
    expect(spool.queued('sess-1')).toBe(0)
  })

  it('drain awaits pending disk writes before resolving', async () => {
    const { fn } = fakeFetch([{ status: 200 }])
    const spool = new SessionHubSpool({ hubUrl: 'http://dsh', token: 'tok', dir, fetch: fn })
    spool.record('sess-1', '/work', event(1))
    await spool.drain(1000)
    await expect(readFile(join(dir, 'sess-1.json'), 'utf8')).rejects.toThrow()
  })

})
