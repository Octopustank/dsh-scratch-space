/**
 * System-prompt section and runtime-context text. The section is a
 * session-stable convention: every session renders the same bytes, so a
 * fork's first assembly matches its inherited system node and the host keeps
 * the parent's cached prefix. Per-session facts — the resolved path, policy
 * verdict, root health, lineage — ride the required runtime-context snapshot,
 * which the host appends only when its content changes.
 * @module
 */
import type { WritabilityVerdict } from './policy.js'

/** Per-session facts rendered into the runtime-context snapshot. */
export interface ContextFacts {
  verdict: WritabilityVerdict
  /** Whether the scratch root itself is currently usable (marker/permissions). */
  rootOk: boolean
  /** Calling session is a subagent child with a known parent. */
  hasParentWork: boolean
  /** Calling session inherited a fork prefix and is not a subagent child. */
  isFork: boolean
  /** Absolute path of this session's scratch directory, when it was resolved. */
  workPath?: string
}

function idlePhrase(hours: number): string {
  return `${hours} hour${hours === 1 ? '' : 's'}`
}

/**
 * Build the session-stable scratch convention section.
 * @param idleHours - profile-wide retention window; the only input, so the
 * text cannot vary per session.
 * @returns the section text, identical across sessions under one config.
 */
export function buildPrompt(idleHours: number): string {
  return [
    'Scratch workspace: when the runtime context names a scratch directory for this session, put throwaway files, probes and one-shot scripts there — never in the project or under `/tmp`. It is a per-session directory on real disk; use the literal path from the runtime context in code and with write/edit. `$DSH_WORK` expands to it only in one-shot bash/pwsh.',
    'Scratch is not a deliverable location: move anything the user should receive out of scratch into the workspace or another path the user can access, and tell the user where it is.',
    `Entries idle for ${idlePhrase(idleHours)} are cleaned automatically. On resuming an old session, or after a cleanup, the directory is recreated empty if it is missing — do not assume old scratch files still exist. To exempt a directory from cleanup (for example a long-running task that writes rarely), create a \`.keep\` file inside it. \`workdir_status\` reports this session's directory, the exempted directories, and the last cleanup.`,
  ].join(' ')
}

/**
 * Build the per-session scratch facts for the runtime-context snapshot.
 * @param facts - resolved writability, root health, scratch path, and lineage.
 * @returns the context text; never instructs writes the policy will deny.
 */
export function buildContext(facts: ContextFacts): string {
  const { verdict, rootOk, hasParentWork, isFork, workPath } = facts
  if (verdict === 'read-only') {
    return 'Scratch workspace: this session runs read-only, so no per-session scratch directory is available and `$DSH_WORK` is not set. Do not create temporary files; return results in your reply instead.'
  }
  if (!rootOk) {
    return 'Scratch workspace: the per-session scratch root is temporarily unavailable (see `workdir_status` for the reason), so `$DSH_WORK` is not set. Do not write temporary files until it is available again; keep anything you must produce in your reply.'
  }
  if (!workPath) {
    return 'Scratch workspace: this session\'s scratch directory could not be resolved (see `workdir_status` for the reason). Do not write temporary files until it is available again; keep anything you must produce in your reply.'
  }
  const lines = [
    `Scratch workspace: this session's scratch is \`${workPath}\`. Use this literal path in code and with write/edit; \`$DSH_WORK\` exists only in one-shot bash/pwsh.`,
  ]
  if (isFork) {
    lines.push('This session is a fork: its scratch directory is new and empty. Files referenced in the inherited history belong to the source session\'s scratch and are not available here — recover them from the history, regenerate them, or ask the user.')
  }
  if (hasParentWork) {
    lines.push('The parent session\'s scratch is `$DSH_PARENT_WORK`; treat it as read-only unless your task explicitly requires writing back.')
  }
  return lines.join(' ')
}
