/**
 * Policy and root-health variants against real services: a workspace-write
 * policy without a scratch grant, a composition without the policy service,
 * and a root that fails verification at startup. Each must keep env, prompt,
 * and status consistent with what enforcement will actually allow.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { renderContextSnapshot, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import type { ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools'
import * as plugin from '../../src/index.js'
import type { StatusValue } from '../../src/status-tool.js'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import { agentFor, buildApp, SessionId } from '../helpers/app.js'
import { sessionDirName } from '../../src/paths.js'
import { makeTempDir, removeTempDir } from '../helpers/temp.js'

describe('policy variants', () => {
  const cleanups: (() => Promise<void>)[] = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup()
  })

  async function variant(policy: Parameters<typeof buildApp>[0], rootOverride?: (base: string) => string) {
    const base = makeTempDir('scratch-variant-')
    const workspace = join(base, 'workspace')
    mkdirSync(workspace)
    const scratchRoot = rootOverride ? rootOverride(base) : join(base, 'scratch')
    const ctx = await buildApp(policy ? { ...policy, workspaceRoot: workspace } : undefined)
    const session = ctx.sessions.create(SessionId('s-1'), { meta: { cwd: workspace } })
    const fiber = await ctx.plugin(plugin, { root: scratchRoot, idleHours: 24, sweepHours: 24, autoCleanup: false })
    cleanups.push(async () => {
      await fiber.dispose()
      await ctx.fiber.dispose()
      removeTempDir(base)
    })
    return { base, workspace, scratchRoot, ctx, session }
  }

  it('self-grants the session directory without any deployment grant', async () => {
    const { ctx, session, scratchRoot } = await variant({ mode: 'workspace-write', workspaceRoot: '' })
    const dir = join(scratchRoot, sessionDirName('s-1'))
    const env = ctx.shellEnv.collect({ agent: agentFor(session) } as ToolExecution)
    expect(env.DSH_WORK).toBe(dir)
    expect(existsSync(dir)).toBe(true)
    const policy = ctx.sandboxPolicy.resolve({ session })
    expect(policy.additionalWritableRoots).toContain(dir)
    expect(policy.additionalWritableRoots).not.toContain(scratchRoot)
    const assembly = await ctx.systemPrompt.assemble({ agent: agentFor(session), scope: agentFor(session) })
    expect(renderPrompt(assembly)).toContain('Scratch workspace')
    expect(renderPrompt(assembly)).not.toContain(dir)
    expect(renderContextSnapshot(assembly)).toContain('this session\'s scratch is `' + dir + '`')
    expect(renderContextSnapshot(assembly)).toContain('literal path')
    const definition = ctx.tools.get('workdir_status')!
    const value = await definition.execute({}, { agent: agentFor(session), signal: new AbortController().signal } as ToolRunContext) as StatusValue
    expect(value.session?.writable).toBe(true)
    expect(value.session?.dir).toBe(dir)
    expect(value.session?.policyMode).toBe('workspace-write')
  })

  it('provides DSH_WORK in an unconfined composition without the policy service', async () => {
    const { ctx, session, scratchRoot } = await variant(undefined)
    const env = ctx.shellEnv.collect({ agent: agentFor(session) } as ToolExecution)
    expect(env.DSH_WORK).toBe(join(scratchRoot, sessionDirName('s-1')))
    const dir = join(scratchRoot, sessionDirName('s-1'))
    const assembly = await ctx.systemPrompt.assemble({ agent: agentFor(session), scope: agentFor(session) })
    expect(renderContextSnapshot(assembly)).toContain('this session\'s scratch is `' + dir + '`')
    const definition = ctx.tools.get('workdir_status')!
    const value = await definition.execute({}, { agent: agentFor(session), signal: new AbortController().signal } as ToolRunContext) as StatusValue
    expect(value.session?.writable).toBe(true)
    expect(value.session?.policyMode).toBeUndefined()
  })

  it('fails closed when the root is a symlink and says so everywhere', async () => {
    const base0 = makeTempDir('scratch-symlink-target-')
    const target = join(base0, 'real')
    mkdirSync(target)
    const { ctx, session, scratchRoot } = await variant(
      { mode: 'workspace-write', workspaceRoot: '' },
      (base) => {
        const link = join(base, 'link-root')
        symlinkSync(target, link)
        return link
      },
    )
    cleanups.push(async () => removeTempDir(base0))
    const env = ctx.shellEnv.collect({ agent: agentFor(session) } as ToolExecution)
    expect(env.DSH_WORK).toBeUndefined()
    const assembly = await ctx.systemPrompt.assemble({ agent: agentFor(session), scope: agentFor(session) })
    expect(renderContextSnapshot(assembly)).toContain('temporarily unavailable')
    const definition = ctx.tools.get('workdir_status')!
    const value = await definition.execute({}, { agent: agentFor(session), signal: new AbortController().signal } as ToolRunContext) as StatusValue
    expect(value.rootState).toBe('disabled')
    expect(value.rootReason).toBe('symlink')
    expect(value.session?.writable).toBe(false)
    expect(existsSync(join(target, sessionDirName('s-1')))).toBe(false)
    void scratchRoot
  })

  it('keeps the section byte-identical across sessions and tells forks their scratch is new', async () => {
    const { ctx, session, workspace } = await variant({ mode: 'workspace-write', workspaceRoot: '' })
    const second = ctx.sessions.create(SessionId('s-2'), { meta: { cwd: workspace } })
    const forked = ctx.sessions.create(SessionId('fork-1'), { seed: [], inheritedEventCount: SessionLogOffset(0), meta: { cwd: workspace, isSeeded: true } })
    const rendered: string[] = []
    for (const s of [session, second, forked]) {
      const assembly = await ctx.systemPrompt.assemble({ agent: agentFor(s), scope: agentFor(s) })
      rendered.push(renderPrompt(assembly))
    }
    // The fork cache contract: divergent section bytes would re-baseline the
    // inherited system node and discard the parent's whole cached prefix.
    expect(rendered[1]).toBe(rendered[0])
    expect(rendered[2]).toBe(rendered[0])
    const forkAssembly = await ctx.systemPrompt.assemble({ agent: agentFor(forked), scope: agentFor(forked) })
    const contextText = renderContextSnapshot(forkAssembly)
    expect(contextText).toContain('This session is a fork')
    expect(contextText).toContain(sessionDirName('fork-1'))
    expect(contextText).not.toContain(sessionDirName('s-1'))
  })
})
