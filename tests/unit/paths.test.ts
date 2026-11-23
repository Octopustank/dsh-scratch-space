import { describe, expect, it } from 'vitest'
import { isDirectChild, isWithin, sanitizeSessionId, sessionDirName, hashDirName, isHashDirNameFor, legacySessionDirName, isManagedDirName, SESSION_DIR_PATTERN, LEGACY_SESSION_DIR_PATTERN } from '../../src/paths.js'

describe('sanitizeSessionId', () => {
  it('keeps safe characters untouched', () => {
    expect(sanitizeSessionId('session-12_AB.cd-ef')).toBe('session-12_AB.cd-ef')
  })
  it('replaces separators and unicode with underscores', () => {
    expect(sanitizeSessionId('a/b\\c:d*e?f"g<h>i|j')).toBe('a_b_c_d_e_f_g_h_i_j')
    expect(sanitizeSessionId('会话-1')).toBe('__-1')
  })
  it('never produces a path separator', () => {
    for (const id of ['../x', '/etc/passwd', '..\\..', 'a/b']) {
      expect(sanitizeSessionId(id)).not.toMatch(/[/\\]/)
    }
  })
})

describe('sessionDirName', () => {
  it('is a 12-character lowercase hex hash matching the managed pattern', () => {
    const name = sessionDirName('session-abc')
    expect(name).toMatch(/^[0-9a-f]{12}$/)
    expect(SESSION_DIR_PATTERN.test(name)).toBe(true)
  })
  it('is deterministic and distinguishes ids', () => {
    expect(sessionDirName('abc')).toBe(sessionDirName('abc'))
    expect(sessionDirName('abc')).not.toBe(sessionDirName('abd'))
    expect(sessionDirName('a/b')).not.toBe(sessionDirName('a_b'))
  })
  it('handles empty and dot-only ids without producing separators', () => {
    for (const id of ['', '..', '../x']) {
      expect(SESSION_DIR_PATTERN.test(sessionDirName(id))).toBe(true)
    }
  })
})

describe('hash extension and identity', () => {
  it('extends to longer prefixes of the same digest', () => {
    expect(hashDirName('s-1', 16).startsWith(sessionDirName('s-1'))).toBe(true)
    expect(hashDirName('s-1', 64)).toHaveLength(64)
  })
  it('isHashDirNameFor accepts supported lengths and rejects foreign names', () => {
    expect(isHashDirNameFor('s-1', sessionDirName('s-1'))).toBe(true)
    expect(isHashDirNameFor('s-1', hashDirName('s-1', 24))).toBe(true)
    expect(isHashDirNameFor('s-1', sessionDirName('other'))).toBe(false)
    expect(isHashDirNameFor('s-1', 'session-s-1')).toBe(false)
    expect(isHashDirNameFor('s-1', 'abc')).toBe(false)
  })
})

describe('legacy naming and managed-name pre-filter', () => {
  it('reproduces the v0.1 name', () => {
    expect(legacySessionDirName('abc')).toBe('session-abc')
    expect(LEGACY_SESSION_DIR_PATTERN.test(legacySessionDirName('a/b'))).toBe(true)
  })
  it('accepts both managed shapes and rejects strangers', () => {
    expect(isManagedDirName(sessionDirName('x'))).toBe(true)
    expect(isManagedDirName('session-old-1')).toBe(true)
    expect(isManagedDirName('pr-work')).toBe(false)
    expect(isManagedDirName('index.html')).toBe(false)
  })
})

describe('isWithin', () => {
  it('accepts the parent itself and descendants', () => {
    expect(isWithin('/a/b', '/a/b')).toBe(true)
    expect(isWithin('/a/b', '/a/b/c/d')).toBe(true)
  })
  it('rejects escape and sibling prefixes', () => {
    expect(isWithin('/a/b', '/a/bc')).toBe(false)
    expect(isWithin('/a/b', '/a/b/../c')).toBe(false)
    expect(isWithin('/a/b', '/a')).toBe(false)
    expect(isWithin('/a/b', '/other')).toBe(false)
  })
})

describe('isDirectChild', () => {
  it('accepts immediate children only', () => {
    expect(isDirectChild('/a/b', '/a/b/c')).toBe(true)
    expect(isDirectChild('/a/b', '/a/b/c/d')).toBe(false)
    expect(isDirectChild('/a/b', '/a/b')).toBe(false)
    expect(isDirectChild('/a/b', '/a/c')).toBe(false)
  })
})
