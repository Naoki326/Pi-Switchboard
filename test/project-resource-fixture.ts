import { DatabaseSync } from 'node:sqlite'
import { changeResource, pinResource, selectResource } from '../src/project-resources.ts'

export function bindRun(db: DatabaseSync, runId: string, projectId: number) {
  pinResource(db, runId, projectId, selectResource(db, projectId))
}

// Reproduce an old registration edit for the switch-ledger tests, before revisions existed.
export function registration(db: DatabaseSync, projectId: number, path: string) {
  changeResource(db, projectId, { id: projectId, revision: 1, path })
  db.prepare('UPDATE project_resources SET revision=1 WHERE id=?').run(projectId)
}

// Only for temporary single-directory fixtures. Restore the actual pre-upgrade constraint.
export function legacyProjects(file: string) {
  const db = new DatabaseSync(file)
  try {
    db.exec(`PRAGMA foreign_keys=OFF; BEGIN;
      CREATE TABLE old_projects(id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE) STRICT;
      INSERT INTO old_projects SELECT id,name,path FROM project_scopes;
      DROP VIEW project_scopes; DROP VIEW run_sources; DROP VIEW IF EXISTS candidate_sources;
      DROP TABLE run_resources; DROP TABLE project_resources; DROP TABLE projects;
      ALTER TABLE old_projects RENAME TO projects; COMMIT`)
  } finally { db.close() }
}
