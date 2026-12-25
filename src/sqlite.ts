import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface SqliteReader {
  hasTable(name: string): boolean
  all<T extends Record<string, unknown>>(sql: string): T[]
}

interface NodeSqliteModule {
  DatabaseSync: new (
    location: string,
    options?: { open?: boolean; readOnly?: boolean }
  ) => {
    prepare(sql: string): { all(): Record<string, unknown>[] }
    close(): void
  }
}

interface SqlJsDatabase {
  exec(sql: string): { columns: string[]; values: unknown[][] }[]
  close(): void
}

interface SqlJsStatic {
  Database: new (data?: Uint8Array) => SqlJsDatabase
}

export type SqliteBackendKind = 'node:sqlite' | 'sql.js' | 'unavailable'

let cachedNodeSqlite: NodeSqliteModule | null | undefined
let cachedSqlJs: SqlJsStatic | null | undefined

async function loadNodeSqlite(): Promise<NodeSqliteModule | null> {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite
  try {
    const mod = (await import('node:sqlite')) as unknown as NodeSqliteModule
    if (mod && typeof mod.DatabaseSync === 'function') {
      cachedNodeSqlite = mod
      return mod
    }
  } catch {
    // Fallback below
  }
  cachedNodeSqlite = null
  return null
}

async function loadOptionalSqlJs(): Promise<SqlJsStatic | null> {
  if (cachedSqlJs !== undefined) return cachedSqlJs
  try {
    const dynamicImport = new Function('m', 'return import(m)') as (m: string) => Promise<unknown>
    const mod = (await dynamicImport('sql.js')) as { default?: () => Promise<SqlJsStatic> }
    if (typeof mod?.default === 'function') {
      cachedSqlJs = await mod.default()
      return cachedSqlJs
    }
  } catch {
    // sql.js not installed
  }
  cachedSqlJs = null
  return null
}

export async function detectSqliteBackend(): Promise<SqliteBackendKind> {
  if (await loadNodeSqlite()) return 'node:sqlite'
  if (await loadOptionalSqlJs()) return 'sql.js'
  return 'unavailable'
}

export class SqliteBackendUnavailableError extends Error {
  readonly code = 'SQLITE_UNAVAILABLE'
  constructor() {
    super('Neither Node built-in node:sqlite (Node 22.5+) nor sql.js is available.')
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

function wrapNodeSqliteDb(
  db: InstanceType<NodeSqliteModule['DatabaseSync']>
): SqliteReader {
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

function wrapSqlJsDb(db: SqlJsDatabase): SqliteReader {
  const runAll = <T extends Record<string, unknown>>(sql: string): T[] => {
    const res = db.exec(sql)
    const first = res[0]
    if (!first) return []
    return first.values.map((row) => {
      const obj: Record<string, unknown> = {}
      for (let i = 0; i < first.columns.length; i++) {
        obj[first.columns[i]!] = row[i]
      }
      return obj as T
    })
  }
  let tableSet: Set<string> | null = null
  return {
    hasTable(name: string): boolean {
      if (!tableSet) {
        const rows = runAll<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table'"
        )
        tableSet = new Set(rows.map((r) => r.name))
      }
      return tableSet.has(name)
    },
    all: runAll
  }
}

export async function withReadOnlySqlite<T>(
  dbPath: string,
  fn: (reader: SqliteReader) => T | Promise<T>
): Promise<T> {
  const nodeSqlite = await loadNodeSqlite()
  const hasWalOrShm = fs.existsSync(`${dbPath}-wal`) || fs.existsSync(`${dbPath}-shm`)

  if (nodeSqlite) {
    const runWithCopy = async (): Promise<T> => {
      const { tmpDir, copyPath } = copySqliteTrioToTemp(dbPath)
      try {
        const db = new nodeSqlite.DatabaseSync(copyPath, { open: true, readOnly: true })
        try {
          return await fn(wrapNodeSqliteDb(db))
        } finally {
          db.close()
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    }

    // If WAL or SHM files are present, always copy trio to temp dir so live sessions are never blocked
    if (hasWalOrShm) {
      return runWithCopy()
    }

    try {
      const db = new nodeSqlite.DatabaseSync(dbPath, { open: true, readOnly: true })
      try {
        return await fn(wrapNodeSqliteDb(db))
      } finally {
        db.close()
      }
    } catch {
      // Fallback to temp copy if file is locked or in WAL mode without visible -wal file
      return runWithCopy()
    }
  }

  const sqlJs = await loadOptionalSqlJs()
  if (sqlJs) {
    const bytes = fs.readFileSync(dbPath)
    const db = new sqlJs.Database(bytes)
    try {
      return await fn(wrapSqlJsDb(db))
    } finally {
      db.close()
    }
  }

  throw new SqliteBackendUnavailableError()
}
