/**
 * Real-composition test: real Cordis services (session store, shell-env,
 * system prompt, tools, sandbox policy, subprocess, bwrap sandbox, sandboxing
 * bash executor) with the plugin loaded through ctx.plugin exactly as the
 * loader mounts it. No model calls: the bash executor is driven directly with
 * the same collect/resolve/execute sequence dsh-tool-bash uses.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import { renderPrompt, renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import { sessionDirName } from '../../src/paths.js'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import type { ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Session } from '@deepseek-ai/dsh-session'
import * as plugin from '../../src/index.js'
import { OWNER_MARKER_NAME, parseOwnerMarker, readMarkerJson } from '../../src/markers.js'
import type { StatusValue } from '../../src/status-tool.js'
import { agentFor, buildApp, SessionId } from '../helpers/app.js'
import { makeTempDir, removeTempDir } from '../helpers/temp.js'

describe('real composition with sandboxing bash', () => {
  let base: string
  let workspace: string
  let scratchRoot: string
  let ctx: Context
  let pluginFiber: Fiber
  let rootSession: Session
  let workPath: string

  beforeAll(async () => {
    base = makeTempDir('scratch-composition-')
    workspace = join(base, 'workspace')
    mkdirSync(workspace)
    scratchRoot = join(base, 'scratch')
    // No deployment grant for the scratch root: the plugin must self-register
    // each session's directory (the v0.2 behavior under test).
    ctx = await buildApp({ mode: 'workspace-write', workspaceRoot: workspace })
    // Session exists BEFORE plugin load: covers mid-session installation.
    rootSession = ctx.sessions.create(SessionId('root-1'), { meta: { cwd: workspace } })
    pluginFiber = await ctx.plugin(plugin, { root: scratchRoot, idleHours: 24, sweepHours: 24, autoCleanup: false })
    // Create the session directory before the delayed startup sweep so the
    // sweep observably scans it and skips it as live.
    ctx.shellEnv.collect({ agent: agentFor(rootSession) } as ToolExecution)
    await new Promise(resolve => setTimeout(resolve, 1_200))
  })

  afterAll(async () => {
    await ctx.fiber.dispose()
    removeTempDir(base)
  })

  it('shows the scratch section to a session created before plugin load', async () => {
    const assembly = await ctx.systemPrompt.assemble({ agent: agentFor(rootSession), scope: agentFor(rootSession) })
    expect(assembly.sections.some(s => s.name === 'scratch-space')).toBe(true)
    const text = renderPrompt(assembly)
    expect(text).toContain('Scratch workspace')
    expect(text).toContain('$DSH_WORK')
    expect(renderContextSnapshot(assembly)).toContain('this session\'s scratch is')
  })

  it('resolves DSH_WORK and lazily creates the marked session directory', () => {
    const env = ctx.shellEnv.collect({ agent: agentFor(rootSession) } as ToolExecution)
    workPath = join(scratchRoot, sessionDirName('root-1'))
    expect(env.DSH_WORK).toBe(workPath)
    expect(existsSync(workPath)).toBe(true)
    const marker = parseOwnerMarker(readMarkerJson(join(workPath, OWNER_MARKER_NAME)))
    expect(marker?.sessionId).toBe('root-1')
    expect(marker?.workspace).toBe(workspace)
  })

  it('shares one scratch directory across two bash calls under real confinement', async () => {
    const env = ctx.shellEnv.collect({ agent: agentFor(rootSession) } as ToolExecution)
    const policy = ctx.sandboxPolicy.resolve({ session: rootSession })
    const write = ctx.shell.resolve({
      command: 'printf hello > "$DSH_WORK/probe.txt" && cat "$DSH_WORK/probe.txt"',
      workdir: workspace,
      dshEnv: env,
      sandboxPolicy: policy,
      timeoutMs: 20_000,
    })
    const first = await (await ctx.shell.execute(write)).result()
    expect(first.exitCode).toBe(0)
    expect(first.stdout.text.trim()).toBe('hello')
    expect(first.sandbox?.mode).toBe('workspace-write')
    expect(first.sandbox?.denied).toBe(false)
    const read = ctx.shell.resolve({
      command: 'cat "$DSH_WORK/probe.txt"',
      workdir: workspace,
      dshEnv: ctx.shellEnv.collect({ agent: agentFor(rootSession) } as ToolExecution),
      sandboxPolicy: policy,
      timeoutMs: 20_000,
    })
    const second = await (await ctx.shell.execute(read)).result()
    expect(second.exitCode).toBe(0)
    expect(second.stdout.text.trim()).toBe('hello')
    expect(readFileSync(join(workPath, 'probe.txt'), 'utf8')).toBe('hello')
  })

  it('denies writes outside the granted roots', async () => {
    // Probe under $HOME, not /tmp: the sandbox grants an ephemeral private
    // /tmp tmpfs, where a write would "succeed" into a discarded layer.
    const outside = join(os.homedir(), `.scratch-escape-probe-${Date.now()}`)
    const policy = ctx.sandboxPolicy.resolve({ session: rootSession })
    const spec = ctx.shell.resolve({
      command: `printf escape > '${outside}'`,
      workdir: workspace,
      dshEnv: ctx.shellEnv.collect({ agent: agentFor(rootSession) } as ToolExecution),
      sandboxPolicy: policy,
      timeoutMs: 20_000,
    })
    const result = await (await ctx.shell.execute(spec)).result()
    expect(existsSync(outside)).toBe(false)
    expect(result.sandbox?.denied === true || result.exitCode !== 0).toBe(true)
    rmSync(outside, { force: true })
  })

  it('reports status through the full dispatch pipeline', async () => {
    expect(ctx.tools.get('workdir_status')).toBeDefined()
    // Real pipeline: argument validation, execution, canonical output schema
    // validation, and rendering — the same path a model call takes.
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('status-1'), name: 'workdir_status', arguments: '{}' }],
      agent: agentFor(rootSession),
      signal: new AbortController().signal,
    })
    const outcome = batch.results[0]!.result
    expect(outcome.isError).toBe(false)
    if (outcome.isError) return
    const value = outcome.value as unknown as StatusValue
    expect(value.root).toBe(scratchRoot)
    expect(value.rootState).toBe('ready')
    expect(value.session?.dir).toBe(workPath)
    expect(value.session?.writable).toBe(true)
    expect(value.session?.policyMode).toBe('workspace-write')
    expect(value.usage.dirCount).toBeGreaterThanOrEqual(1)
    expect(value.lastSweep?.dryRun).toBe(true)
    expect(value.lastSweep?.scanned).toBeGreaterThanOrEqual(1)
    expect(value.lastSweep?.skipped['live']).toBeGreaterThanOrEqual(1)
    expect(value.lastSweep?.deletedCount).toBe(0)
    expect(outcome.content[0]).toMatchObject({ type: 'text' })
    expect((outcome.content[0] as { text: string }).text).toContain('Scratch root')
  })

  it('gives subagent children their own directory plus a parent reference', async () => {
    const child = ctx.sessions.create(SessionId('child-1'), {
      meta: { cwd: workspace, origin: 'subagent', parentSession: SessionId('root-1') },
    })
    const env = ctx.shellEnv.collect({ agent: agentFor(child) } as ToolExecution)
    expect(env.DSH_WORK).toBe(join(scratchRoot, sessionDirName('child-1')))
    expect(env.DSH_PARENT_WORK).toBe(join(scratchRoot, sessionDirName('root-1')))
    const childMarker = parseOwnerMarker(readMarkerJson(join(scratchRoot, sessionDirName('child-1'), OWNER_MARKER_NAME)))
    expect(childMarker?.parentSession).toBe('root-1')
    const assembly = await ctx.systemPrompt.assemble({ agent: agentFor(child), scope: agentFor(child) })
    expect(renderContextSnapshot(assembly)).toContain('$DSH_PARENT_WORK')
    const definition = ctx.tools.get('workdir_status')!
    const parentStatus = await definition.execute({}, { agent: agentFor(rootSession), signal: new AbortController().signal } as ToolRunContext) as StatusValue
    expect(parentStatus.children.map(c => c.sessionId)).toContain('child-1')
    const childStatus = await definition.execute({}, { agent: agentFor(child), signal: new AbortController().signal } as ToolRunContext) as StatusValue
    expect(childStatus.parentWork?.path).toBe(join(scratchRoot, sessionDirName('root-1')))
    expect(childStatus.parentWork?.exists).toBe(true)
  })

  it('grants only the session directory, never the shared root', async () => {
    const policy = ctx.sandboxPolicy.resolve({ session: rootSession })
    expect(policy.additionalWritableRoots).toContain(workPath)
    expect(policy.additionalWritableRoots).not.toContain(scratchRoot)
    const stray = join(scratchRoot, 'stray-probe.txt')
    const spec = ctx.shell.resolve({
      command: `printf escape > '${stray}'`,
      workdir: workspace,
      dshEnv: ctx.shellEnv.collect({ agent: agentFor(rootSession) } as ToolExecution),
      sandboxPolicy: policy,
      timeoutMs: 20_000,
    })
    await (await ctx.shell.execute(spec)).result()
    // The root lives under the sandbox's private /tmp layer, where a refused
    // write can report success into a discarded view; the real-disk effect is
    // the guarantee that matters.
    expect(existsSync(stray)).toBe(false)
  })

  it('shows the session directory in the rendered sandbox policy line', async () => {
    const assembly = await ctx.systemPrompt.assemble({ agent: agentFor(rootSession), scope: agentFor(rootSession) })
    const contextText = renderContextSnapshot(assembly)
    expect(contextText).toContain(workPath)
    expect(contextText).not.toContain(`"${scratchRoot}"`)
  })

  it('grants a session created after plugin load before its first bash', async () => {
    const late = ctx.sessions.create(SessionId('late-1'), { meta: { cwd: workspace } })
    const dir = join(scratchRoot, sessionDirName('late-1'))
    const policy = ctx.sandboxPolicy.resolve({ session: late })
    expect(policy.additionalWritableRoots).toContain(dir)
    expect(existsSync(dir)).toBe(true)
    const env = ctx.shellEnv.collect({ agent: agentFor(late) } as ToolExecution)
    expect(env.DSH_WORK).toBe(dir)
  })

  it('adapts env and prompt when the session switches to read-only', async () => {
    setSandboxMode(rootSession, 'read-only')
    try {
      const env = ctx.shellEnv.collect({ agent: agentFor(rootSession) } as ToolExecution)
      expect(env.DSH_WORK).toBeUndefined()
      const assembly = await ctx.systemPrompt.assemble({ agent: agentFor(rootSession), scope: agentFor(rootSession) })
      expect(renderContextSnapshot(assembly)).toContain('read-only')
      expect(renderContextSnapshot(assembly)).not.toContain(workPath)
      // Section bytes must not move when the policy flips: the convention is
      // session-stable so inherited prefixes stay valid across mode changes.
      expect(renderPrompt(assembly)).toContain('Scratch workspace')
      expect(renderPrompt(assembly)).not.toContain('read-only')
    } finally {
      setSandboxMode(rootSession, 'workspace-write')
    }
  })

  it('removes every contribution on unload and keeps directories', async () => {
    await pluginFiber.dispose()
    expect(ctx.shellEnv.list().some(v => v.contributor === 'scratch-space')).toBe(false)
    expect(ctx.tools.get('workdir_status')).toBeUndefined()
    const assembly = await ctx.systemPrompt.assemble({ agent: agentFor(rootSession), scope: agentFor(rootSession) })
    expect(assembly.sections.some(s => s.name === 'scratch-space')).toBe(false)
    expect(renderContextSnapshot(assembly)).not.toContain('Scratch workspace')
    expect(existsSync(workPath)).toBe(true)
  })
})
