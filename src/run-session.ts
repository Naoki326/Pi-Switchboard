import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import type { Run } from './model.ts'

// Only a recorded Run can supply a session. In particular, a code tree may
// belong to several deliveries with different conversations.
export function openRunSession(db: DatabaseSync, dir: string, cwd: string, id: string) {
  const folder = join(dir, 'sessions')
  // The service owns writer.sqlite exclusively. Check and register synchronously,
  // before SDK setup can yield or write anything; ending the Run releases it.
  function reserve(manager: SessionManager, mode: NonNullable<Run['sessionMode']> | null) {
    db.prepare('UPDATE runs SET sessionId=?, file=? WHERE id=?').run(manager.getSessionId(), manager.getSessionFile()!, id)
    return { manager, mode }
  }
  const source = db.prepare(`SELECT r.sessionFrom, s.id, s.file, s.sessionId, s.sessionLeaf
    FROM runs r LEFT JOIN runs s ON s.id=r.sessionFrom AND s.taskId=r.taskId
      AND s.agentId=r.agentId AND s.ownerChangeId IS r.ownerChangeId
      AND s.access IS r.access AND s.cwd IS r.cwd AND s.parentRunId IS NULL
    WHERE r.id=?`).get(id)!
  if (!source.id || !source.sessionLeaf) {
    const mode = !source.sessionFrom ? null : source.id ? 'unverified' : 'separate'
    return reserve(SessionManager.create(cwd, folder), mode)
  }
  const file = String(source.file)
  const leaf = String(source.sessionLeaf)
  // Pi initializes an empty file on open. Never let that stand in for a restore.
  if (!statSync(file, { throwIfNoEntry: false })?.size) throw Error('原会话缺失或为空，未恢复执行')
  const manager = SessionManager.open(file, folder)
  const end = manager.getEntry(leaf)
  if (manager.getSessionId() !== source.sessionId || manager.getHeader()?.cwd !== cwd ||
      end?.type !== 'custom' || end.customType !== 'switchboard.run' || end.data !== source.id ||
      manager.getBranch(leaf)[0]?.parentId !== null) {
    throw Error('无法核实原会话或执行结束位置，未恢复执行')
  }
  if (manager.getLeafId() !== leaf || db.prepare("SELECT 1 FROM runs WHERE status='running' AND sessionId=?").get(source.sessionId)) {
    manager.createBranchedSession(leaf)
    return reserve(manager, 'fork')
  }
  return reserve(manager, 'resume')
}
