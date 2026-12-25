import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface SqliteReader {
  hasTable(name: string): boolean
  all<T extends Record<string, unknown>>(sql: string): T[]
}

interface NodeSqliteDatabase {
  prepare(sql: string): { all(): Record<string, unknown>[] }
  close(): void
}

interface NodeSqliteModule {
  DatabaseSync: new (
    location: string,
    options?: { open?: boolean; readOnly?: boolean }
  ) => NodeSqliteDatabase
}

export type SqliteBackendKind = 'node:sqlite' | 'unavailable'

let cachedNodeSqlite: NodeSqliteModule | null | undefined

async function loadNodeSqlite(): Promise<NodeSqliteModule | null> {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite
  try {
    const mod = (await import('node:sqlite')) as unknown as NodeSqliteModule
    if (mod && typeof mod.DatabaseSync === 'function') {
      cachedNodeSqlite = mod
      return mod
    }
  } catch {
    // node:sqlite unavailable on runtimes older than Node 22.5
  }
  cachedNodeSqlite = null
  return null
}

export async function detectSqliteBackend(): Promise<SqliteBackendKind> {
  return (await loadNodeSqlite()) ? 'node:sqlite' : 'unavailable'
}

export class SqliteBackendUnavailableError extends Error {
  readonly code = 'SQLITE_UNAVAILABLE'
  constructor() {
    super(
      'Node built-in node:sqlite (Node 22.5+ / Orca Node 24 runtime) is required to read Antigravity SQLite databases.'
    )
  }
}

function copySqliteTrioToTemp(dbPath: string): { tmpDir: string; copyPath: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-sqlite-'))
  const base = path.basename(dbPath)
  const copyPath = path.join(tmpDir, base)
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      const src = dbPath + suffix
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, copyPath + suffix)
      }
    }
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    throw err
  }
  return { tmpDir, copyPath }
}

function wrapNodeSqliteDb(db: NodeSqliteDatabase): SqliteReader {
  let tableSet: Set<string> | null = null
  return {
    hasTable(name: string): boolean {
      if (!tableSet) {
        const rows = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
        tableSet = new Set(
          rows.map((r) => (typeof r.name === 'string' ? r.name : ''))
        )
      }
      return tableSet.has(name)
    },
    all<T extends Record<string, unknown>>(sql: string): T[] {
      return db.prepare(sql).all() as T[]
    }
  }
}

export async function withReadOnlySqlite<T>(
  dbPath: string,
  fn: (reader: SqliteReader) => T | Promise<T>
): Promise<T> {
  const nodeSqlite = await loadNodeSqlite()
  if (!nodeSqlite) {
    throw new SqliteBackendUnavailableError()
  }

  const hasWalOrShm = fs.existsSync(`${dbPath}-wal`) || fs.existsSync(`${dbPath}-shm`)

  let db: NodeSqliteDatabase | null = null
  let tmpDir: string | null = null

  const openFromTempCopy = (): void => {
    const copied = copySqliteTrioToTemp(dbPath)
    tmpDir = copied.tmpDir
    db = new nodeSqlite.DatabaseSync(copied.copyPath, { open: true, readOnly: true })
  }

  try {
    if (hasWalOrShm) {
      // WAL/SHM present: always copy trio to temp dir so live sessions are never blocked
      openFromTempCopy()
    } else {
      try {
        db = new nodeSqlite.DatabaseSync(dbPath, { open: true, readOnly: true })
        // Probe schema table once during open phase to detect lock/WAL-open errors before running fn
        db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").all()
      } catch {
        if (db) {
          try {
            db.close()
          } catch {
            // Ignore close failure
          }
          db = null
        }
        openFromTempCopy()
      }
    }

    // Run caller callback exactly once; errors thrown by fn propagate directly without retrying
    return await fn(wrapNodeSqliteDb(db!))
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        // Ignore close failure
      }
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }
}
