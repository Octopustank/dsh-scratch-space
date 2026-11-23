import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { fakeSession } from '../helpers/temp.js'
import { resolveVerdict } from '../../src/policy.js'

function fakeCtx(policy?: SandboxExecutionPolicy, recorded: { session?: unknown } = {}): Context {
  return {
    get(name: string) {
      if (name !== 'sandboxPolicy' || !policy) return undefined
      return {
        resolve(request?: { session?: unknown }) {
          recorded.session = request?.session
          return policy
        },
      }
    },
  } as unknown as Context
}

describe('resolveVerdict', () => {
  it('reports policy-absent without the sandbox policy service', () => {
    expect(resolveVerdict(fakeCtx()).verdict).toBe('policy-absent')
  })
  it('reports read-only mode', () => {
    const ctx = fakeCtx({ mode: 'read-only', workspaceRoot: '/w' })
    expect(resolveVerdict(ctx).verdict).toBe('read-only')
  })
  it('treats danger-full-access as writable', () => {
    const ctx = fakeCtx({ mode: 'danger-full-access', workspaceRoot: '/w' })
    expect(resolveVerdict(ctx).verdict).toBe('writable')
  })
  it('treats workspace-write as writable without any configured grant (the plugin self-registers)', () => {
    const ctx = fakeCtx({ mode: 'workspace-write', workspaceRoot: '/w' })
    expect(resolveVerdict(ctx).verdict).toBe('writable')
    expect(resolveVerdict(ctx, fakeSession('s-1', { cwd: '/elsewhere' })).verdict).toBe('writable')
  })
  it('passes the calling session to policy resolution', () => {
    const recorded: { session?: unknown } = {}
    const session = fakeSession('s-1', { cwd: '/w' })
    const ctx = fakeCtx({ mode: 'workspace-write', workspaceRoot: '/w' }, recorded)
    resolveVerdict(ctx, session)
    expect(recorded.session).toBe(session)
  })
})
