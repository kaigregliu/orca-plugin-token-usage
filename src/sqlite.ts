import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export interface SqliteReader {
  hasTable(name: string): boolean
  all<T extends Record<string, unknown>>(sql: string): T[]
}

export interface ReadOnlySqliteOptions {
  /** @internal Test hook invoked immediately after copying the main DB file during temp snapshot. */
  onAfterMainCopy?: (attempt: number) => void
  /** @internal Maximum temp-copy retry attempts when concurrent WAL checkpoints/writes occur. */
  maxSnapshotAttempts?: number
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

const DEFAULT_MAX_SNAPSHOT_ATTEMPTS = 5

interface DbFileStamp {
  size: number
  mtimeMs: number
  headerStampHex: string
}

interface WalFileStamp {
  exists: boolean
  size: number
  mtimeMs: number
  headerHex: string
}

function readDbFileStamp(dbPath: string): DbFileStamp | null {
  try {
    const st = fs.statSync(dbPath)
    let headerStampHex = ''
    const fd = fs.openSync(dbPath, 'r')
    try {
      const hdr = Buffer.alloc(100)
      const bytesRead = fs.readSync(fd, hdr, 0, 100, 0)
      if (bytesRead >= 32) {
        // Bytes 24..31: SQLite file change counter + DB size in pages; bytes 92..95: version-valid-for
        const changeAndPages = hdr.subarray(24, 32).toString('hex')
        const versionValidFor = bytesRead >= 96 ? hdr.subarray(92, 96).toString('hex') : ''
        headerStampHex = `${changeAndPages}:${versionValidFor}`
      }
    } finally {
      fs.closeSync(fd)
    }
    return { size: st.size, mtimeMs: st.mtimeMs, headerStampHex }
  } catch {
    return null
  }
}

function readWalFileStamp(walPath: string): WalFileStamp {
  try {
    const st = fs.statSync(walPath)
    let headerHex = ''
    const fd = fs.openSync(walPath, 'r')
    try {
      const hdr = Buffer.alloc(32)
      const bytesRead = fs.readSync(fd, hdr, 0, 32, 0)
      if (bytesRead > 0) {
        headerHex = hdr.subarray(0, bytesRead).toString('hex')
      }
    } finally {
      fs.closeSync(fd)
    }
    return { exists: true, size: st.size, mtimeMs: st.mtimeMs, headerHex }
  } catch {
    return { exists: false, size: 0, mtimeMs: 0, headerHex: '' }
  }
}

function sameDbStamp(a: DbFileStamp | null, b: DbFileStamp | null): boolean {
  if (!a || !b) return false
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.headerStampHex === b.headerStampHex
}

function sameWalStamp(a: WalFileStamp, b: WalFileStamp): boolean {
  return (
    a.exists === b.exists &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.headerHex === b.headerHex
  )
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // Keep this short awaited backoff timer referenced so standalone Node callers
    // with no other open handles do not exit with code 13 before the retry fires.
    setTimeout(resolve, ms)
  })
}

async function copySqliteSnapshotToTemp(
  dbPath: string,
  options?: ReadOnlySqliteOptions
): Promise<{ tmpDir: string; copyPath: string }> {
  const walPath = `${dbPath}-wal`
  const maxAttempts = Math.max(
    1,
    Math.floor(options?.maxSnapshotAttempts ?? DEFAULT_MAX_SNAPSHOT_ATTEMPTS)
  )

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const beforeDb = readDbFileStamp(dbPath)
    const beforeWal = readWalFileStamp(walPath)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-sqlite-'))
    const base = path.basename(dbPath)
    const copyPath = path.join(tmpDir, base)
    let walEnoent = false

    try {
      fs.copyFileSync(dbPath, copyPath)
      options?.onAfterMainCopy?.(attempt)

      // Intentionally omit -shm so SQLite recovers the isolated temp WAL cleanly without stale shared memory.
      try {
        fs.copyFileSync(walPath, `${copyPath}-wal`)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') {
          walEnoent = true
        } else {
          throw err
        }
      }
    } catch (err) {
      safeRemoveDir(tmpDir)
      throw err
    }

    const afterDb = readDbFileStamp(dbPath)
    const afterWal = readWalFileStamp(walPath)

    const dbUnchanged = sameDbStamp(beforeDb, afterDb)
    const walUnchanged = sameWalStamp(beforeWal, afterWal)
    const walDisappearedMidCopy = beforeWal.exists && (walEnoent || !afterWal.exists)
    const walAppearedAfterEnoent = walEnoent && afterWal.exists

    if (dbUnchanged && walUnchanged && !walDisappearedMidCopy && !walAppearedAfterEnoent) {
      return { tmpDir, copyPath }
    }

    // On final retry, tolerate pure append-only WAL growth when the main DB and WAL salt/checkpoint
    // sequence are unchanged, so busy live WAL DBs still read cleanly while torn/checkpointed snapshots retry/fail.
    const safeAppendOnlyWalGrowth =
      attempt === maxAttempts - 1 &&
      dbUnchanged &&
      beforeWal.exists &&
      !walEnoent &&
      afterWal.exists &&
      beforeWal.headerHex !== '' &&
      beforeWal.headerHex === afterWal.headerHex &&
      afterWal.size >= beforeWal.size

    if (safeAppendOnlyWalGrowth) {
      return { tmpDir, copyPath }
    }

    safeRemoveDir(tmpDir)
    if (attempt < maxAttempts - 1) {
      await sleepMs(5 * (attempt + 1))
    }
  }

  throw new Error(
    `SQLite snapshot copy was unstable across ${maxAttempts} attempts (concurrent WAL checkpoint or write)`
  )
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
  fn: (reader: SqliteReader) => T | Promise<T>,
  options?: ReadOnlySqliteOptions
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

  const openFromTempCopy = async (): Promise<void> => {
    const copied = await copySqliteSnapshotToTemp(dbPath, options)
    tmpDir = copied.tmpDir
    // Open the disposable temp copy read-write so SQLite can rebuild -shm and recover WAL frames
    // without touching or blocking the original database.
    db = new nodeSqlite.DatabaseSync(copied.copyPath, { open: true, readOnly: false })
  }

  try {
    if (hasWalOrShm) {
      // WAL/SHM present: always copy to temp dir so live sessions are never blocked and uncommitted
      // WAL frames are always recovered (never use immutable=1 when -wal/-shm exist).
      await openFromTempCopy()
    } else {
      const { isWalMode, mtimeMs } = readSqliteHeaderInfo(dbPath)
      if (isWalMode) {
        // Opening a WAL-mode DB directly without immutable=1 causes SQLite to create -wal/-shm
        // sidecars in the source directory. For recently modified or UNC WAL DBs, copy to temp to
        // avoid any concurrent writer race; for idle local closed WAL DBs with no sidecars, open
        // via ?immutable=1 URI and re-verify no sidecars/modifications appeared before running queries.
        const isUnc = dbPath.startsWith('\\\\')
        const isIdle = Date.now() - mtimeMs >= IDLE_IMMUTABLE_WAL_MS
        if (!isUnc && isIdle) {
          const beforeDb = readDbFileStamp(dbPath)
          try {
            const uri = `${pathToFileURL(dbPath).href}?immutable=1`
            db = new nodeSqlite.DatabaseSync(uri, { open: true, readOnly: true })
            db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').all()
            if (hasWalSidecarFiles(dbPath) || !sameDbStamp(beforeDb, readDbFileStamp(dbPath))) {
              closeCurrentDb()
              await openFromTempCopy()
            }
          } catch {
            closeCurrentDb()
            await openFromTempCopy()
          }
        } else {
          await openFromTempCopy()
        }
      } else {
        try {
          db = new nodeSqlite.DatabaseSync(dbPath, { open: true, readOnly: true })
          // Probe schema table once during open phase to detect lock/WAL-open errors before running fn
          db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').all()
        } catch {
          closeCurrentDb()
          await openFromTempCopy()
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
