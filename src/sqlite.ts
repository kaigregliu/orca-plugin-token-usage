import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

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

const IDLE_IMMUTABLE_WAL_MS = 60_000

function hasWalSidecarFiles(dbPath: string): boolean {
  return fs.existsSync(`${dbPath}-wal`) || fs.existsSync(`${dbPath}-shm`)
}

function readSqliteHeaderInfo(dbPath: string): { isWalMode: boolean; mtimeMs: number } {
  try {
    const st = fs.statSync(dbPath)
    const fd = fs.openSync(dbPath, 'r')
    try {
      const hdr = Buffer.alloc(20)
      const bytesRead = fs.readSync(fd, hdr, 0, 20, 0)
      const isSqlite =
        bytesRead >= 20 && hdr.subarray(0, 16).toString('utf8') === 'SQLite format 3\0'
      const isWalMode = isSqlite && (hdr[18] === 2 || hdr[19] === 2)
      return { isWalMode, mtimeMs: st.mtimeMs }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return { isWalMode: false, mtimeMs: Date.now() }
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

  const hasWalOrShm = hasWalSidecarFiles(dbPath)

  let db: NodeSqliteDatabase | null = null
  let tmpDir: string | null = null

  const closeCurrentDb = (): void => {
    if (!db) return
    try {
      db.close()
    } catch {
      // Ignore close failure
    }
    db = null
  }

  const openFromTempCopy = (): void => {
    const copied = copySqliteSnapshotToTemp(dbPath)
    tmpDir = copied.tmpDir
    // Open the disposable temp copy read-write so SQLite can rebuild -shm and recover WAL frames
    // without touching or blocking the original database.
    db = new nodeSqlite.DatabaseSync(copied.copyPath, { open: true, readOnly: false })
  }

  try {
    if (hasWalOrShm) {
      // WAL/SHM present: always copy to temp dir so live sessions are never blocked and uncommitted
      // WAL frames are always recovered (never use immutable=1 when -wal/-shm exist).
      openFromTempCopy()
    } else {
      const { isWalMode, mtimeMs } = readSqliteHeaderInfo(dbPath)
      if (isWalMode) {
        // Opening a WAL-mode DB directly without immutable=1 causes SQLite to create -wal/-shm
        // sidecars in the source directory. For recently modified or UNC WAL DBs, copy to temp to
        // avoid any concurrent writer race; for idle local closed WAL DBs with no sidecars, open
        // via ?immutable=1 URI and re-verify no sidecars appeared before running caller queries.
        const isUnc = dbPath.startsWith('\\\\')
        const isIdle = Date.now() - mtimeMs >= IDLE_IMMUTABLE_WAL_MS
        if (!isUnc && isIdle) {
          try {
            const uri = `${pathToFileURL(dbPath).href}?immutable=1`
            db = new nodeSqlite.DatabaseSync(uri, { open: true, readOnly: true })
            db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').all()
            if (hasWalSidecarFiles(dbPath)) {
              closeCurrentDb()
              openFromTempCopy()
            }
          } catch {
            closeCurrentDb()
            openFromTempCopy()
          }
        } else {
          openFromTempCopy()
        }
      } else {
        try {
          db = new nodeSqlite.DatabaseSync(dbPath, { open: true, readOnly: true })
          // Probe schema table once during open phase to detect lock/WAL-open errors before running fn
          db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').all()
        } catch {
          closeCurrentDb()
          openFromTempCopy()
        }
      }
    }

    // Run caller callback exactly once; errors thrown by fn propagate directly without retrying
    return await fn(wrapNodeSqliteDb(db!))
  } finally {
    closeCurrentDb()
    if (tmpDir) {
      safeRemoveDir(tmpDir)
    }
  }
}
