/**
 * The read-only `workdir_status` tool: reports root health, the calling
 * session's scratch directory (ensured on demand), bounded disk usage, child
 * session directories, and the last sweep result. The canonical value is a
 * programming-friendly object; the renderer produces the model-facing text.
 * @module
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { SweepBudgets } from './sweep.js'

/** Canonical status value returned by the tool. */
export interface StatusValue {
  root: string
  rootState: 'ready' | 'report-only' | 'disabled'
  rootReason?: string
  cleanupSupported: boolean
  dryRun: boolean
  idleHours: number
  sweepHours: number
  session?: {
    id: string
    dir?: string
    exists: boolean
    writable: boolean
    policyMode?: string
    unavailableReason?: string
  }
  parentWork?: { path: string; exists: boolean }
  children: { sessionId: string; dirName: string; exists: boolean }[]
  kept: { sessionId: string; dirName: string; bytes: number; newestMtimeMs: number; parentSession?: string }[]
  usage: {
    dirCount: number
    /** Managed session directories visible under the root, when the root listing was readable. */
    totalDirCount?: number
    totalBytes: number
    oldestMtimeMs?: number
    newestMtimeMs?: number
    truncated: boolean
  }
  quarantine?: { entries: number }
  lastSweep?: {
    at: number
    durationMs: number
    dryRun: boolean
    scanned: number
    candidateCount: number
    deletedCount: number
    drained?: number
    deferred: number
    skipped: Record<string, number>
    errorCount: number
    rootError?: string
    aborted?: boolean
  }
  warnings: string[]
}

/** Usage-scan budgets for the status tool (smaller than sweep budgets). */
export const STATUS_BUDGETS: SweepBudgets = { dirMs: 300, dirNodes: 5_000, totalMs: 1_500, maxDirs: 500, drainMs: 0 }

const statusSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    root: { type: 'string', required: true },
    rootState: { type: 'string', enum: ['ready', 'report-only', 'disabled'], required: true },
    rootReason: { type: 'string' },
    cleanupSupported: { type: 'boolean', required: true },
    dryRun: { type: 'boolean', required: true },
    idleHours: { type: 'number', required: true },
    sweepHours: { type: 'number', required: true },
    session: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', required: true },
        dir: { type: 'string' },
        exists: { type: 'boolean', required: true },
        writable: { type: 'boolean', required: true },
        policyMode: { type: 'string' },
        unavailableReason: { type: 'string' },
      },
    },
    parentWork: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', required: true },
        exists: { type: 'boolean', required: true },
      },
    },
    children: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', required: true },
          dirName: { type: 'string', required: true },
          exists: { type: 'boolean', required: true },
        },
      },
    },
    kept: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', required: true },
          dirName: { type: 'string', required: true },
          bytes: { type: 'number', required: true },
          newestMtimeMs: { type: 'number', required: true },
          parentSession: { type: 'string' },
        },
      },
    },
    usage: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        dirCount: { type: 'number', required: true },
        totalDirCount: { type: 'number' },
        totalBytes: { type: 'number', required: true },
        oldestMtimeMs: { type: 'number' },
        newestMtimeMs: { type: 'number' },
        truncated: { type: 'boolean', required: true },
      },
    },
    quarantine: {
      type: 'object',
      additionalProperties: false,
      properties: {
        entries: { type: 'number', required: true },
      },
    },
    lastSweep: {
      type: 'object',
      additionalProperties: false,
      properties: {
        at: { type: 'number', required: true },
        durationMs: { type: 'number', required: true },
        dryRun: { type: 'boolean', required: true },
        scanned: { type: 'number', required: true },
        candidateCount: { type: 'number', required: true },
        deletedCount: { type: 'number', required: true },
        drained: { type: 'number' },
        deferred: { type: 'number', required: true },
        skipped: { type: 'object', additionalProperties: true, required: true },
        errorCount: { type: 'number', required: true },
        rootError: { type: 'string' },
        aborted: { type: 'boolean' },
      },
    },
    warnings: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let unit = 'B'
  for (const next of units) {
    if (value < 1024) break
    value /= 1024
    unit = next
  }
  return `${value.toFixed(1)} ${unit}`
}

/**
 * Pure model-facing rendering of one status value.
 * @param value - the validated canonical status.
 * @returns concise plain-text lines.
 */
export function renderStatus(value: StatusValue): string {
  const lines: string[] = []
  lines.push(`Scratch root: ${value.root} (${value.rootState}${value.rootReason ? `, ${value.rootReason}` : ''})`)
  if (value.session) {
    const s = value.session
    if (s.dir) {
      lines.push(`Session dir: ${s.dir} (writable: ${s.writable ? 'yes' : 'no'})`)
    } else {
      lines.push(`Session dir: unavailable (${s.unavailableReason ?? 'unknown'})`)
    }
    if (s.policyMode) lines.push(`Sandbox mode: ${s.policyMode}`)
  } else {
    lines.push('Session dir: not applicable (agentless call)')
  }
  if (value.parentWork) {
    lines.push(`Parent scratch: ${value.parentWork.path} (${value.parentWork.exists ? 'present' : 'missing'})`)
  }
  if (value.children.length > 0) {
    lines.push(`Child sessions: ${value.children.map(c => c.sessionId).join(', ')}`)
  }
  if (value.kept.length > 0) {
    lines.push(`Kept sessions (${value.kept.length}): ${value.kept.map(k => `${k.sessionId} [${k.dirName}, ${formatBytes(k.bytes)}]`).join('; ')}`)
  } else {
    lines.push('Kept sessions: none')
  }
  const u = value.usage
  const dirCount = u.totalDirCount !== undefined && u.totalDirCount !== u.dirCount
    ? `${u.dirCount} of ${u.totalDirCount}`
    : `${u.dirCount}`
  lines.push(`Usage: ${dirCount} session dirs, ${formatBytes(u.totalBytes)}${u.truncated ? ' (partial, budget reached)' : ''}`)
  if (value.quarantine) {
    lines.push(`Quarantine: ${value.quarantine.entries} entries awaiting incremental deletion`)
  }
  if (value.lastSweep) {
    const s = value.lastSweep
    lines.push(`Last sweep: ${new Date(s.at).toISOString()} dryRun=${s.dryRun} scanned=${s.scanned} candidates=${s.candidateCount} deleted=${s.deletedCount} drained=${s.drained ?? 0} deferred=${s.deferred} errors=${s.errorCount}${s.rootError ? ` rootError=${s.rootError}` : ''}`)
  } else {
    lines.push('Last sweep: none yet')
  }
  lines.push(`Cleanup: ${value.cleanupSupported ? (value.dryRun ? 'dry-run' : 'active') : 'unsupported on this platform'}, idle ${value.idleHours}h, every ${value.sweepHours}h`)
  if (value.warnings.length > 0) {
    lines.push(`Warnings: ${value.warnings.join(' | ')}`)
  }
  return lines.join('\n')
}

/**
 * Create the status tool definition bound to one plugin instance's collector.
 * @param collect - gathers the canonical status for one execution.
 * @returns the registry-ready tool definition.
 */
export function createStatusTool(collect: (exec: ToolRunContext) => Promise<StatusValue>): ToolDefinition {
  return defineTool({
    name: 'workdir_status',
    description: 'Read-only status of the per-session scratch workspace: root path and health, this session\'s scratch directory (created on demand when writable), bounded disk usage, child session directories, and the last cleanup sweep. Call this to obtain the absolute path of $DSH_WORK for tools that do not expand shell variables.',
    parameters: {},
    output: {
      schema: statusSchema,
      render: (_args, value) => [{ type: 'text', text: renderStatus(value as StatusValue) }],
    },
    async execute(_args, exec) {
      return collect(exec)
    },
  })
}
