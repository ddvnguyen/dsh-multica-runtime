import { describe, expect, it, vi } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  parseLaunchArgs,
  selectBiliContextForNewSession,
  type BiliContextSelectionService,
} from '../src/index.js'

const session = { id: 'multica-test' } as unknown as Session

function fakeBiliService(recorded: boolean | undefined): BiliContextSelectionService {
  return {
    select: vi.fn((_session: Session, _enabled: boolean) => {}),
    selectionOf: vi.fn((_session: Session) => recorded),
  }
}

describe('parseLaunchArgs: --bili-context (M-1021)', () => {
  it('parses --stdio alone with bili off', () => {
    expect(parseLaunchArgs(['--stdio'])).toEqual({ mode: 'stdio', biliContext: false })
  })

  it('parses --stdio with --bili-context', () => {
    expect(parseLaunchArgs(['--stdio', '--bili-context'])).toEqual({ mode: 'stdio', biliContext: true })
  })

  it('accepts the flag before the mode', () => {
    expect(parseLaunchArgs(['--bili-context', '--stdio'])).toEqual({ mode: 'stdio', biliContext: true })
  })

  it('parses probe and list-models without the flag', () => {
    expect(parseLaunchArgs(['--probe'])).toEqual({ mode: 'probe', biliContext: false })
    expect(parseLaunchArgs(['--list-models'])).toEqual({ mode: 'list-models', biliContext: false })
  })

  it('rejects --bili-context with a non-stdio mode', () => {
    expect(() => parseLaunchArgs(['--probe', '--bili-context'])).toThrow(/only valid with --stdio/)
    expect(() => parseLaunchArgs(['--list-models', '--bili-context'])).toThrow(/only valid with --stdio/)
  })

  it('rejects a repeated --bili-context', () => {
    expect(() => parseLaunchArgs(['--stdio', '--bili-context', '--bili-context'])).toThrow(/at most once/)
  })

  it('rejects unknown flags loudly so a version mismatch fails fast', () => {
    expect(() => parseLaunchArgs(['--stdio', '--future-flag'])).toThrow(/unsupported launch argument/)
    expect(() => parseLaunchArgs(['--stdio', '--bili-context=true'])).toThrow(/unsupported launch argument/)
    expect(() => parseLaunchArgs(['--stdio', 'positional'])).toThrow(/unsupported launch argument/)
  })

  it('rejects zero or two modes', () => {
    expect(() => parseLaunchArgs([])).toThrow(/expected exactly one mode/)
    expect(() => parseLaunchArgs(['--bili-context'])).toThrow(/expected exactly one mode/)
    expect(() => parseLaunchArgs(['--stdio', '--probe'])).toThrow(/expected exactly one mode/)
    expect(() => parseLaunchArgs(['--stdio', '--stdio'])).toThrow(/expected exactly one mode/)
  })
})

describe('selectBiliContextForNewSession', () => {
  it('records bili-on on a fresh session', () => {
    const bili = fakeBiliService(undefined)
    selectBiliContextForNewSession(bili, session)
    expect(bili.select).toHaveBeenCalledWith(session, true)
  })

  it('records bili-on over a recorded off selection while the session is blank', () => {
    const bili = fakeBiliService(false)
    selectBiliContextForNewSession(bili, session)
    expect(bili.select).toHaveBeenCalledWith(session, true)
  })

  it('does not re-record when the session already selected bili on', () => {
    const bili = fakeBiliService(true)
    selectBiliContextForNewSession(bili, session)
    expect(bili.select).not.toHaveBeenCalled()
  })

  it('fails loudly when no bili-session service is composed', () => {
    expect(() => selectBiliContextForNewSession(undefined, session)).toThrow(/no biliContext/)
  })
})
