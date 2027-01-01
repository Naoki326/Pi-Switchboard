import { statSync } from 'node:fs'
import { basename } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Project, ProjectResource } from './model.ts'
import { projectRoot } from './project.ts'

function identity(path: string) {
  if (projectRoot(path) !== path) throw Error('项目目录指向已变化，请核对路径')
  const stat = statSync(path, { bigint: true })
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

// Rebuild the referenced table without renaming it. Existing foreign keys keep their target.
export function installResources(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_resources'").get()) return
  if (db.isTransaction) throw Error('历史软件不能在回退检查时升级项目资源')
  db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE')
  try {
    db.exec(`CREATE TABLE project_resources (
      id INTEGER PRIMARY KEY, projectId INTEGER NOT NULL REFERENCES projects, revision INTEGER NOT NULL,
      path TEXT NOT NULL, identity TEXT, removed INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE UNIQUE INDEX active_resource ON project_resources(projectId,path) WHERE removed=0;
    CREATE TABLE run_resources (
      runId TEXT PRIMARY KEY REFERENCES runs, projectId INTEGER REFERENCES projects,
      resourceId INTEGER REFERENCES project_resources, revision INTEGER, inputTree TEXT
    ) STRICT;
    CREATE TABLE project_ids(id INTEGER PRIMARY KEY, name TEXT NOT NULL) STRICT;
    INSERT INTO project_ids SELECT id,name FROM projects;`)
    const add = db.prepare('INSERT INTO project_resources(id,projectId,revision,path,identity) VALUES(?,?,1,?,?)')
    for (const { id, path } of db.prepare('SELECT id,path FROM projects').all()) {
      let key = null
      try { key = identity(String(path)) } catch { /* unavailable directory */ }
      add.run(id, id, path, key)
    }
    db.exec(`DROP TABLE projects; ALTER TABLE project_ids RENAME TO projects;
      CREATE VIEW project_scopes AS SELECT p.id,p.name,
        CASE WHEN count(r.id)=1 THEN min(r.path) END AS path,
        group_concat(r.id || ':' || r.revision ORDER BY r.id) AS stamp
        FROM projects p LEFT JOIN project_resources r ON r.projectId=p.id AND r.removed=0 GROUP BY p.id;
      CREATE VIEW run_sources AS SELECT b.runId,b.projectId AS id,r.path,r.id AS resourceId,r.revision
        FROM run_resources b JOIN project_resources r ON r.id=b.resourceId AND r.projectId=b.projectId
        JOIN runs s ON s.id=b.runId AND s.cwd=r.path
        WHERE r.revision=b.revision AND r.removed=0 AND r.identity IS NOT NULL;
      INSERT INTO run_resources(runId,projectId)
        SELECT s.id,t.projectId FROM tasks t JOIN runs s ON s.id=t.acceptedRunId AND s.taskId=t.id
        JOIN acceptances a ON a.taskId=t.id AND a.runId=s.id AND a.cycle=t.cycle AND a.revision=s.revision
        JOIN project_resources r ON r.projectId=t.projectId AND r.path=s.cwd
        WHERE t.acceptedAt=a.acceptedAt AND s.access='develop' AND s.agentId IS NOT NULL;`)
    if (db.prepare('PRAGMA foreign_key_check').get()) throw Error('项目升级后历史引用不完整')
    db.exec('COMMIT')
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.exec('PRAGMA foreign_keys=ON')
  }
}

export function projects(db: DatabaseSync): Project[] {
  const byProject = new Map<number, ProjectResource[]>()
  for (const row of db.prepare('SELECT projectId,id,revision,path FROM project_resources WHERE removed=0 ORDER BY id').all()) {
    const key = Number(row.projectId)
    const resources = byProject.get(key) ?? []
    resources.push({ id: Number(row.id), revision: Number(row.revision), path: String(row.path) })
    byProject.set(key, resources)
  }
  return db.prepare('SELECT id,name FROM projects ORDER BY id DESC').all().map(row => {
    const id = Number(row.id), resources = byProject.get(id) ?? []
    return { id, name: String(row.name), resources, path: resources.length === 1 ? resources[0].path : undefined }
  })
}

export function registerProject(db: DatabaseSync, input: { name?: string; path?: string; create?: boolean }) {
  const path = input?.path?.trim() ? projectRoot(input.path.trim()) : undefined
  const name = input?.name?.trim() || (path && (basename(path) || path))
  if (!name) throw Error('请填写项目名称')
  if (path && input.create !== true && input.name === undefined) {
    const matches = db.prepare('SELECT projectId FROM project_resources WHERE path=? AND removed=0').all(path)
    if (matches.length > 1) throw Error('目录关联多个项目，请按项目编号选择')
    if (matches.length) return Number(matches[0].projectId)
  }
  const id = Number(db.prepare('INSERT INTO projects(name) VALUES(?)').run(name).lastInsertRowid)
  if (path) changeResource(db, id, { path })
  return id
}

function conflict(): never {
  throw Object.assign(Error('项目资源已变化，请重新选择'), { status: 409 })
}

export function changeResource(db: DatabaseSync, projectId: number, input: { id?: number; revision?: number; path?: string; remove?: boolean }) {
  if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw Error('项目未登记')
  const { id, revision, remove } = input
  if (remove === true) {
    if (!id || !revision || !db.prepare(`UPDATE project_resources SET removed=1,revision=revision+1
      WHERE id=? AND revision=? AND projectId=? AND removed=0`).run(id, revision, projectId).changes) conflict()
    return
  }
  const path = projectRoot(input.path?.trim() ?? '')
  const key = identity(path)
  if (id === undefined && revision === undefined) {
    db.prepare('INSERT INTO project_resources(projectId,revision,path,identity) VALUES(?,1,?,?)').run(projectId, path, key)
  } else if (!id || !revision || !db.prepare(`UPDATE project_resources SET revision=revision+1,path=?,identity=?
    WHERE id=? AND revision=? AND projectId=? AND removed=0`).run(path, key, id, revision, projectId).changes) conflict()
}

export type ResourceChoice = Pick<ProjectResource, 'id' | 'revision'>

export function selectResource(db: DatabaseSync, projectId: number | null, choice?: ResourceChoice | null) {
  if (choice === null) return null
  const rows = db.prepare('SELECT * FROM project_resources WHERE projectId=? AND removed=0').all(projectId)
  if (choice === undefined && !rows.length) return null
  if (choice === undefined && rows.length > 1) throw Error('项目有多个资源，请选择本次使用的目录')
  const row = choice === undefined ? rows[0] : rows.find(r => r.id === choice.id && r.revision === choice.revision)
  if (!row || !row.identity || identity(String(row.path)) !== row.identity) conflict()
  return { id: Number(row.id), revision: Number(row.revision), path: String(row.path) }
}

export function boundResource(db: DatabaseSync, runId: string, projectId: number | null) {
  const row = db.prepare(`SELECT r.cwd,b.id,b.resourceId,b.revision FROM runs r
    LEFT JOIN run_sources b ON b.runId=r.id WHERE r.id=?`).get(runId)
  if (!row || row.cwd === null) return null
  if (!row.resourceId || row.id !== projectId) throw Error('原代码版本不属于当前项目或资源已变化，请重新委派')
  return { id: Number(row.resourceId), revision: Number(row.revision) }
}

export function legacyAcceptance(db: DatabaseSync, runId: string, projectId: number | null, resource: ProjectResource | null) {
  if (!resource || resource.id !== projectId || resource.revision !== 1) return false
  const row = db.prepare(`SELECT r.startedAt FROM run_resources b JOIN runs r ON r.id=b.runId
    JOIN acceptances a ON a.taskId=r.taskId AND a.runId=b.runId AND a.revision=r.revision AND a.cycle=r.cycle
    WHERE b.runId=? AND b.projectId=? AND b.resourceId IS NULL AND r.cwd=?`).get(runId, projectId, resource.path)
  if (!row) return false
  const born = statSync(resource.path).birthtimeMs
  return born > 0 && born <= Date.parse(String(row.startedAt))
}

export function releaseRootMatches(db: DatabaseSync, runId: string, project: string) {
  const pin = db.prepare('SELECT id,resourceId,revision FROM run_sources WHERE runId=?').get(runId)
  if (!pin) return false
  try {
    return selectResource(db, Number(pin.id), { id: Number(pin.resourceId), revision: Number(pin.revision) })?.path === project
  } catch { return false }
}

export function verifyInputRoot(db: DatabaseSync, runId: string, path: string) {
  const row = db.prepare('SELECT projectId FROM run_resources WHERE runId=?').get(runId)
  if (!row) {
    if (db.prepare('SELECT 1 FROM internal_runs WHERE runId=? AND projectId IS NULL').get(runId)) return
    conflict()
  }
  const id = Number(row.projectId)
  if (selectResource(db, id, boundResource(db, runId, id))?.path !== path) conflict()
}

export function pinResource(db: DatabaseSync, runId: string, projectId: number | null, resource: ProjectResource | null) {
  db.prepare('INSERT INTO run_resources(runId,projectId,resourceId,revision) VALUES(?,?,?,?)')
    .run(runId, projectId, resource?.id ?? null, resource?.revision ?? null)
}
