import { describe, expect, it } from 'vitest'
import { applyIdleGrace } from '../../src/index.js'

describe('applyIdleGrace', () => {
  it('starts a grace window when retention changes', () => {
    expect(applyIdleGrace(168, 24, 0, 1000, 300000)).toEqual({ prevIdle: 24, graceUntil: 301000, active: true })
  })
  it('stays active within the window after a change', () => {
    expect(applyIdleGrace(24, 24, 301000, 100000, 300000).active).toBe(true)
  })
  it('expires after the window', () => {
    expect(applyIdleGrace(24, 24, 301000, 400000, 300000).active).toBe(false)
  })
  it('no grace when unchanged and no prior window', () => {
    expect(applyIdleGrace(24, 24, 0, 1000, 300000).active).toBe(false)
  })
  it('restarts the window on a new change', () => {
    const r = applyIdleGrace(24, 72, 301000, 200000, 300000)
    expect(r.graceUntil).toBe(500000)
    expect(r.active).toBe(true)
  })
})
