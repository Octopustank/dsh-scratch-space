import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { OWNER_MARKER_NAME, writeMarkerJson, type OwnerMarker } from '../../src/markers.js'
import { sessionDirName } from '../../src/paths.js'

/** Create one session directory with a valid marker and a controlled age. */
export function makeSessionDir(root: string, id: string, opts: { ageHours?: number; createdHoursAgo?: number; keep?: 'dot' | 'upper'; corruptMarker?: boolean; parentSession?: string; future?: boolean } = {}): string {
  const dirName = sessionDirName(id)
  const dir = join(root, dirName)
  mkdirSync(dir, { mode: 0o700 })
  const marker: OwnerMarker = {
    kind: 'dsh-scratch-space-owner', version: 1, sessionId: id, dirName,
    createdAt: Date.now() - (opts.createdHoursAgo ?? opts.ageHours ?? 48) * 3_600_000, token: randomUUID(),
  }
  if (opts.parentSession) marker.parentSession = opts.parentSession
  if (opts.corruptMarker) {
    writeFileSync(join(dir, OWNER_MARKER_NAME), '{corrupt')
  } else {
    writeMarkerJson(join(dir, OWNER_MARKER_NAME), marker)
  }
  writeFileSync(join(dir, 'probe.txt'), 'some data')
  const ageMs = (opts.ageHours ?? 48) * 3_600_000
  const stamp = opts.future ? new Date(Date.now() + 3_600_000) : new Date(Date.now() - ageMs)
  utimesSync(join(dir, 'probe.txt'), stamp, stamp)
  if (!opts.corruptMarker) utimesSync(join(dir, OWNER_MARKER_NAME), stamp, stamp)
  utimesSync(dir, stamp, stamp)
  if (opts.keep === 'dot') writeFileSync(join(dir, '.keep'), '')
  if (opts.keep === 'upper') writeFileSync(join(dir, 'KEEP'), '')
  return dir
}
