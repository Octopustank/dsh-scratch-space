import { describe, expect, it } from 'vitest'
import { buildPrompt } from '../../src/prompt.js'

describe('buildPrompt', () => {
  const writable = { verdict: 'writable' as const, rootOk: true, idleHours: 24, hasParentWork: false }
  it('names $DSH_WORK, the idle window, and the recreate-empty rule', () => {
    const text = buildPrompt(writable)
    expect(text).toContain('$DSH_WORK')
    expect(text).toContain('24 hours')
    expect(text).toContain('recreated empty')
    expect(text).toContain('workdir_status')
    expect(text).not.toContain('DSH_PARENT_WORK')
  })
  it('requires deliverables to leave scratch with a communicated location', () => {
    const text = buildPrompt(writable)
    expect(text).toContain('not a deliverable location')
    expect(text).toContain('another path the user can access')
    expect(text).toContain('tell the user where it is')
  })
  it('documents the .keep exemption and its trigger', () => {
    const text = buildPrompt(writable)
    expect(text).toContain('.keep')
    expect(text).toContain('long-running task that writes rarely')
  })
  it('reflects configured idle hours with correct pluralization', () => {
    expect(buildPrompt({ ...writable, idleHours: 1 })).toContain('1 hour ')
    expect(buildPrompt({ ...writable, idleHours: 48 })).toContain('48 hours')
  })
  it('adds parent guidance only for subagent children', () => {
    const text = buildPrompt({ ...writable, hasParentWork: true })
    expect(text).toContain('$DSH_PARENT_WORK')
    expect(text).toContain('read-only unless your task explicitly requires writing back')
  })
  it('never instructs writes under read-only policy', () => {
    const text = buildPrompt({ ...writable, verdict: 'read-only' })
    expect(text).toContain('read-only')
    expect(text).toContain('not set')
    expect(text).not.toContain('use `$DSH_WORK` for temporary files')
  })
  it('reports an unhealthy root without promising writability', () => {
    const text = buildPrompt({ ...writable, rootOk: false })
    expect(text).toContain('temporarily unavailable')
    expect(text).toContain('not set')
  })
  it('treats absent policy service as writable (unconfined composition)', () => {
    expect(buildPrompt({ ...writable, verdict: 'policy-absent' })).toContain('use `$DSH_WORK`')
  })
  it('returns non-empty text for every policy/root/lineage combination', () => {
    // An empty section text withdraws the scratch convention from the prompt.
    for (const verdict of ['writable', 'read-only', 'policy-absent'] as const) {
      for (const rootOk of [true, false]) {
        for (const hasParentWork of [true, false]) {
          expect(buildPrompt({ verdict, rootOk, idleHours: 168, hasParentWork }).trim().length).toBeGreaterThan(0)
        }
      }
    }
  })
})
