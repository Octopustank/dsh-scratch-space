import { describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createStatusTool, renderStatus, type StatusValue } from '../../src/status-tool.js'

const full: StatusValue = {
  root: '/home/user/.dsh/cache/scratch/web',
  rootState: 'ready',
  cleanupSupported: true,
  dryRun: true,
  idleHours: 24,
  sweepHours: 24,
  session: { id: 's-1', dir: '/home/user/.dsh/cache/scratch/web/session-s-1', exists: true, writable: true, policyMode: 'workspace-write' },
  parentWork: { path: '/home/user/.dsh/cache/scratch/web/session-p-1', exists: false },
  children: [{ sessionId: 'child-1', dirName: 'session-child-1', exists: true }],
  kept: [],
  usage: { dirCount: 3, totalBytes: 2048, oldestMtimeMs: 1_700_000_000_000, newestMtimeMs: 1_700_000_100_000, truncated: false },
  lastSweep: { at: 1_700_000_000_000, durationMs: 12, dryRun: true, scanned: 3, candidateCount: 1, deletedCount: 0, deferred: 0, skipped: { recent: 2 }, errorCount: 0 },
  warnings: ['example warning'],
}

describe('renderStatus', () => {
  it('renders every major fact for the model', () => {
    const text = renderStatus(full)
    expect(text).toContain(full.root)
    expect(text).toContain('session-s-1')
    expect(text).toContain('writable: yes')
    expect(text).toContain('workspace-write')
    expect(text).toContain('Parent scratch')
    expect(text).toContain('child-1')
    expect(text).toContain('3 session dirs')
    expect(text).toContain('2.0 KiB')
    expect(text).toContain('Last sweep')
    expect(text).toContain('dry-run')
    expect(text).toContain('example warning')
  })
  it('renders kept sessions with sizes', () => {
    const text = renderStatus({ ...full, kept: [{ sessionId: 'kept-1', dirName: 'abc123abc123', bytes: 2048, newestMtimeMs: 1_700_000_000_000 }] })
    expect(text).toContain('Kept sessions (1)')
    expect(text).toContain('kept-1')
    expect(text).toContain('2.0 KiB')
  })
  it('reports when no sessions are kept', () => {
    expect(renderStatus(full)).toContain('Kept sessions: none')
  })
  it('renders the quarantine backlog and drained count', () => {
    const text = renderStatus({ ...full, quarantine: { entries: 2 }, lastSweep: { ...full.lastSweep!, drained: 5 } })
    expect(text).toContain('Quarantine: 2')
    expect(text).toContain('drained=5')
  })
  it('handles agentless calls and missing sweeps', () => {
    const text = renderStatus({ ...full, session: undefined, parentWork: undefined, lastSweep: undefined, children: [], warnings: [] })
    expect(text).toContain('agentless')
    expect(text).toContain('none yet')
  })
  it('reports unavailable session directories with reasons', () => {
    const text = renderStatus({ ...full, session: { id: 's-1', exists: false, writable: false, unavailableReason: 'root-unavailable' } })
    expect(text).toContain('unavailable (root-unavailable)')
  })
  it('marks partial usage and unsupported platforms', () => {
    const text = renderStatus({ ...full, usage: { ...full.usage, truncated: true }, cleanupSupported: false, rootState: 'disabled', rootReason: 'symlink' })
    expect(text).toContain('partial')
    expect(text).toContain('unsupported')
    expect(text).toContain('symlink')
  })
  it('reports the total directory count when the scan is truncated', () => {
    const text = renderStatus({ ...full, usage: { ...full.usage, dirCount: 2, totalDirCount: 9, truncated: true } })
    expect(text).toContain('2 of 9 session dirs')
    expect(text).toContain('partial')
  })
  it('renders sweep root errors and aborted sweeps', () => {
    const text = renderStatus({ ...full, lastSweep: { ...full.lastSweep!, rootError: 'root-marker-mismatch', aborted: true } })
    expect(text).toContain('rootError=root-marker-mismatch')
  })
  it('renders sessions without a policy mode', () => {
    const text = renderStatus({ ...full, session: { id: 's-1', dir: '/d', exists: true, writable: true } })
    expect(text).not.toContain('Sandbox mode')
  })
  it('formats byte units', () => {
    expect(renderStatus({ ...full, usage: { dirCount: 1, totalBytes: 512, truncated: false } })).toContain('512 B')
    expect(renderStatus({ ...full, usage: { dirCount: 1, totalBytes: 5 * 1024 * 1024, truncated: false } })).toContain('5.0 MiB')
  })
})

describe('createStatusTool', () => {
  it('returns the collector value and declares an empty parameter schema', async () => {
    const tool = createStatusTool(async () => full)
    expect(tool.name).toBe('workdir_status')
    expect(tool.description).toContain('$DSH_WORK')
    const exec = { signal: new AbortController().signal } as ToolRunContext
    await expect(tool.execute({}, exec)).resolves.toEqual(full)
    const content = tool.output.render({}, full as unknown as Record<string, never>)
    expect(content[0]).toMatchObject({ type: 'text' })
  })
})
