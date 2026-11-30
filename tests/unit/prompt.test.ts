import { describe, expect, it } from 'vitest'
import { buildContext, buildPrompt } from '../../src/prompt.js'

describe('buildPrompt (session-stable section)', () => {
  it('states the convention without any per-session fact', () => {
    const text = buildPrompt(168)
    expect(text).toContain('Scratch workspace')
    expect(text).toContain('runtime context')
    expect(text).toContain('literal path')
    expect(text).toContain('one-shot bash/pwsh')
    expect(text).toContain('never in the project or under `/tmp`')
    expect(text).toContain('168 hours')
    expect(text).toContain('inactive')
    expect(text).toContain('creation')
    expect(text).toContain('recreated empty')
    expect(text).toContain('.keep')
    expect(text).toContain('workdir_status')
    expect(text).not.toContain('$DSH_PARENT_WORK')
  })
  it('requires deliverables to leave scratch with a communicated location', () => {
    const text = buildPrompt(24)
    expect(text).toContain('not a deliverable location')
    expect(text).toContain('another path the user can access')
    expect(text).toContain('tell the user where it is')
  })
  it('reflects configured idle hours with correct pluralization', () => {
    expect(buildPrompt(1)).toContain('1 hour,')
    expect(buildPrompt(48)).toContain('48 hours')
  })
  it('is a pure function of profile-wide config, never of the caller', () => {
    // The fork cache contract: two sessions under one config cannot diverge
    // here, so a fork's inherited system node never needs re-baselining.
    expect(buildPrompt(168)).toBe(buildPrompt(168))
  })
})

describe('buildContext (per-session facts)', () => {
  const writable = {
    verdict: 'writable' as const,
    rootOk: true,
    hasParentWork: false,
    isFork: false,
    workPath: '/tmp/dsh-scratch-test/session-abc',
  }
  it('names the resolved scratch path and the literal-path rule', () => {
    const text = buildContext(writable)
    expect(text).toContain('`/tmp/dsh-scratch-test/session-abc`')
    expect(text).toContain('literal path')
    expect(text).not.toContain('$DSH_PARENT_WORK')
    expect(text).not.toContain('fork')
  })
  it('tells a fork its scratch is new and empty, without further instructions', () => {
    const text = buildContext({ ...writable, isFork: true })
    expect(text).toContain('This session is a fork')
    expect(text).toContain('new and empty')
    expect(text).not.toContain('source session')
    expect(text).not.toContain('ask the user')
    expect(text).toContain('`/tmp/dsh-scratch-test/session-abc`')
  })
  it('adds parent guidance only for subagent children', () => {
    const text = buildContext({ ...writable, hasParentWork: true })
    expect(text).toContain('$DSH_PARENT_WORK')
    expect(text).toContain('read-only unless your task explicitly requires writing back')
  })
  it('never instructs writes under read-only policy', () => {
    const text = buildContext({ ...writable, verdict: 'read-only' })
    expect(text).toContain('read-only')
    expect(text).toContain('not set')
    expect(text).not.toContain('/tmp/dsh-scratch-test')
  })
  it('reports an unhealthy root without promising writability', () => {
    const text = buildContext({ ...writable, rootOk: false })
    expect(text).toContain('temporarily unavailable')
    expect(text).toContain('not set')
  })
  it('treats absent policy service as writable (unconfined composition)', () => {
    expect(buildContext({ ...writable, verdict: 'policy-absent' })).toContain('/tmp/dsh-scratch-test/session-abc')
  })
  it('does not promise a path when resolution failed', () => {
    const text = buildContext({ ...writable, workPath: undefined })
    expect(text).toContain('could not be resolved')
    expect(text).not.toContain('/tmp/dsh-scratch-test')
  })
  it('returns non-empty text for every policy/root/lineage combination', () => {
    // An empty context text withdraws the scratch facts from the snapshot.
    for (const verdict of ['writable', 'read-only', 'policy-absent'] as const) {
      for (const rootOk of [true, false]) {
        for (const hasParentWork of [true, false]) {
          for (const isFork of [true, false]) {
            expect(buildContext({ verdict, rootOk, hasParentWork, isFork, workPath: writable.workPath }).trim().length).toBeGreaterThan(0)
          }
        }
      }
    }
  })
})
