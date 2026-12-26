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
      'Node built-in node:sqlite (Node 22.5+ / Orca Node 24 runtime) is required to read SQLite databases.'
    )
  }
}

function safeRemoveDir(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true })
  } catch {
    // Ignore transient Windows Defender or handle-release EBUSY/EPERM on temp cleanup
  }
}

function copySqliteSnapshotToTemp(dbPath: string): { tmpDir: string; copyPath: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-sqlite-'))
  const base = path.basename(dbPath)
  const copyPath = path.join(tmpDir, base)
  try {
    fs.copyFileSync(dbPath, copyPath)
    // Copy -wal if present (tolerating TOCTOU ENOENT if the live app checkpoints/unlinks it).
    // Intentionally omit -shm so SQLite recovers the isolated temp WAL cleanly without stale shared memory.
    try {
      fs.copyFileSync(`${dbPath}-wal`, `${copyPath}-wal`)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') throw err
    }
  } catch (err) {
    safeRemoveDir(tmpDir)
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
    const copied = copySqliteSnapshotToTemp(dbPath)
    tmpDir = copied.tmpDir
    // Open the disposable temp copy read-write so SQLite can rebuild -shm and recover WAL frames
    // without touching or blocking the original database.
    db = new nodeSqlite.DatabaseSync(copied.copyPath, { open: true, readOnly: false })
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
      safeRemoveDir(tmpDir)
    }
  }
}
