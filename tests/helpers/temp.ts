import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Session, SessionHeader } from '@deepseek-ai/dsh-session'

/** Create one disposable test directory under the OS temp area. */
export function makeTempDir(prefix = 'scratch-test-'): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** Remove a test directory tree, ignoring absence. */
export function removeTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}

/** Minimal live-session stand-in for unit tests (real store used in composition). */
export function fakeSession(id: string, header: Partial<SessionHeader> = {}): Session {
  return {
    id,
    header: { version: 4, id, createdAt: Date.now(), isSeeded: false, ...header },
  } as unknown as Session
}
