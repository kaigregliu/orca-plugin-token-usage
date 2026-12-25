import fs from 'node:fs'
import path from 'node:path'
import { PROVIDER_LABELS } from '../providers.ts'
import { SqliteBackendUnavailableError, withReadOnlySqlite } from '../sqlite.ts'
import type {
  AggregatedBucket,
  LocalProviderId,
  SourcePathHealth,
  UsageOrigin,
  UsageRecord
} from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type CachedFileEntry,
  type UsageAdapter,
  asRecord,
  canonicalizeFilePath,
  fileStatFingerprint,
  inferProjectNameFromPath,
  nonEmptyString,
  parseTimestampMs,
  readWalStats,
  recordsToCompactBuckets,
  resolveSqliteDbPath,
  toNonNegInt
} from './index.ts'

function extractModelId(data: Record<string, unknown>, provider: LocalProviderId): string {
  const direct = nonEmptyString(data.modelID) ?? nonEmptyString(data.model)
  if (direct) return direct
  const modelObj = asRecord(data.model)
  const nested = nonEmptyString(modelObj?.modelID) ?? nonEmptyString(modelObj?.id)
  return nested ?? `${provider}-unknown`
}

function parseOpenCodeMessageData(args: {
  provider: LocalProviderId
  rawData: Record<string, unknown>
  rowMsgId?: string
  rowSessionId?: string
  rowTimeCreated?: unknown
  directory?: string
  parentId?: string
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  fallbackTimestampMs: number
}): UsageRecord | null {
  if (args.rawData.role !== 'assistant') return null
  const tokens = asRecord(args.rawData.tokens)
  if (!tokens) return null

  const inputTokens = toNonNegInt(tokens.input)
  const outputTokens = toNonNegInt(tokens.output)
  const reasoningTokens = toNonNegInt(tokens.reasoning)
  const cacheObj = asRecord(tokens.cache)
  const cacheReadTokens = cacheObj ? toNonNegInt(cacheObj.read) : 0
  const cacheWriteTokens = cacheObj ? toNonNegInt(cacheObj.write) : 0

  if (
    inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens + reasoningTokens ===
    0
  ) {
    return null
  }

  const msgId = args.rowMsgId ?? nonEmptyString(args.rawData.id)
  if (!msgId) return null
  const sessionId =
    args.rowSessionId ?? nonEmptyString(args.rawData.sessionID) ?? 'unknown'
  const timeObj = asRecord(args.rawData.time)
  const timestampMs = parseTimestampMs(
    timeObj?.completed ?? timeObj?.created ?? args.rowTimeCreated,
    args.fallbackTimestampMs
  )

  return {
    provider: args.provider,
    origin: args.origin,
    machineId: args.machineId,
    platform: args.platform,
    env: args.env,
    sessionId,
    parentSessionId: args.parentId,
    workspacePath: args.directory,
    projectName: inferProjectNameFromPath(args.directory),
    model: extractModelId(args.rawData, args.provider),
    timestampMs,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    granularity: 'turn',
    dedupKey: `${args.provider}:${sessionId}:${msgId}`
  }
}

function walkJsonFiles(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return []
  const out: string[] = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        stack.push(full)
      } else if (ent.isFile() && ent.name.endsWith('.json')) {
        out.push(full)
      }
    }
  }
  return out
}

interface LegacySessionMeta {
  directory?: string
  parentId?: string
}

function fingerprintLegacySessionDir(storageDir: string): {
  files: string[]
  fingerprint: string
} {
  const sessionDir = path.join(storageDir, 'session')
  const files = walkJsonFiles(sessionDir)
  let maxMtime = 0
  let totalSize = 0
  for (const f of files) {
    try {
      const st = fs.statSync(f)
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs
      totalSize += st.size
    } catch {
      // Ignore unreadable file stat
    }
  }
  return { files, fingerprint: `${files.length}:${maxMtime}:${totalSize}` }
}

function loadLegacySessionMetaMap(files: readonly string[]): Map<string, LegacySessionMeta> {
  const byId = new Map<string, LegacySessionMeta>()
  for (const f of files) {
    try {
      const parsed = asRecord(JSON.parse(fs.readFileSync(f, 'utf8')))
      if (!parsed) continue
      const id = nonEmptyString(parsed.id) ?? path.basename(f, '.json')
      byId.set(id, {
        directory: nonEmptyString(parsed.directory),
        parentId: nonEmptyString(parsed.parentID) ?? nonEmptyString(parsed.parent_id)
      })
    } catch {
      // Ignore malformed legacy session json
    }
  }
  return byId
}

async function readDbMessageIds(dbPath: string): Promise<Set<string>> {
  const ids = new Set<string>()
  await withReadOnlySqlite(dbPath, (db) => {
    if (!db.hasTable('message')) return
    const rows = db.all<{ id?: unknown }>('SELECT id FROM message')
    for (const r of rows) {
      const id = nonEmptyString(r.id)
      if (id) ids.add(id)
    }
  })
  return ids
}

export function createOpenCodeLikeAdapter(config: {
  provider: LocalProviderId
  label: string
  dbFileName: string
  scanLegacyStorageJson: boolean
}): UsageAdapter {
  const { provider, label, dbFileName, scanLegacyStorageJson } = config

  return {
    provider,
    label,

    async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
      const allRecords: UsageRecord[] = []
      const cachedBuckets: AggregatedBucket[] = []
      const updatedCacheEntries: Record<string, CachedFileEntry> = {}
      const activeFileKeys: string[] = []
      const pathHealth: SourcePathHealth[] = []
      const warnings: string[] = []
      const seenSessionIds = new Set<string>()
      const platform = ctx.platform as NodeJS.Platform

      const dbCandidatesByCanon = new Map<
        string,
        { dbPath: string; src: (typeof ctx.sources)[number] }
      >()
      const legacySources: {
        src: (typeof ctx.sources)[number]
        storageDir: string
        messageFiles: string[]
        dbPath: string | null
      }[] = []

      for (const src of ctx.sources) {
        if (!src.exists) {
          pathHealth.push({
            id: src.id,
            path: src.path,
            label: src.label,
            env: src.env,
            origin: src.origin,
            exists: false,
            custom: src.custom,
            fileCount: 0
          })
          continue
        }

        const dbPath = resolveSqliteDbPath(src.path, dbFileName)
        let srcFiles = dbPath ? 1 : 0
        if (dbPath) {
          const canon = canonicalizeFilePath(dbPath, platform)
          if (!dbCandidatesByCanon.has(canon)) {
            dbCandidatesByCanon.set(canon, { dbPath, src })
          }
        }

        if (scanLegacyStorageJson) {
          const storageDir = path.join(src.path, 'storage')
          const msgDir = path.join(storageDir, 'message')
          const messageFiles = walkJsonFiles(msgDir)
          if (messageFiles.length > 0) {
            srcFiles += messageFiles.length
            legacySources.push({ src, storageDir, messageFiles, dbPath })
          }
        }

        pathHealth.push({
          id: src.id,
          path: src.path,
          label: src.label,
          env: src.env,
          origin: src.origin,
          exists: true,
          custom: src.custom,
          fileCount: srcFiles
        })
      }

      const dbMessageIdsByCanon = new Map<string, Set<string>>()
      let sqliteUnavailable = false

      for (const [canon, { dbPath, src }] of dbCandidatesByCanon.entries()) {
        let stat: fs.Stats
        try {
          stat = fs.statSync(dbPath)
        } catch {
          continue
        }
        const { walMtimeMs, walSize } = readWalStats(dbPath)
        const cacheKey = `${provider}::db::${canon}`
        activeFileKeys.push(cacheKey)
        const cached = ctx.cache[cacheKey]
        if (
          cached &&
          cached.mtimeMs === stat.mtimeMs &&
          cached.size === stat.size &&
          (cached.walMtimeMs ?? 0) === walMtimeMs &&
          (cached.walSize ?? 0) === walSize
        ) {
          cachedBuckets.push(...cached.buckets)
          for (const b of cached.buckets) {
            for (const sid of b.sessionIds) seenSessionIds.add(sid)
          }
          for (const w of cached.warnings) {
            if (!warnings.includes(w)) warnings.push(w)
          }
          continue
        }

        if (sqliteUnavailable) continue

        try {
          const dbRecords: UsageRecord[] = []
          const dbWarnings: string[] = []
          const msgIds = new Set<string>()
          const dbSessions = new Set<string>()
          let malformedJson = 0

          await withReadOnlySqlite(dbPath, (db) => {
            if (!db.hasTable('message')) return
            const hasSession = db.hasTable('session')
            const sql = hasSession
              ? 'SELECT m.id, m.session_id, m.time_created, m.data, s.directory, s.parent_id FROM message m LEFT JOIN session s ON s.id = m.session_id'
              : 'SELECT m.id, m.session_id, m.time_created, m.data FROM message m'
            const rows = db.all<{
              id?: unknown
              session_id?: unknown
              time_created?: unknown
              data?: unknown
              directory?: unknown
              parent_id?: unknown
            }>(sql)

            for (const row of rows) {
              const rowMsgId = nonEmptyString(row.id)
              if (rowMsgId) msgIds.add(rowMsgId)
              if (typeof row.data !== 'string' || !row.data.trim()) continue
              let parsed: Record<string, unknown> | null = null
              try {
                parsed = asRecord(JSON.parse(row.data))
              } catch {
                malformedJson++
                continue
              }
              if (!parsed) continue
              const rec = parseOpenCodeMessageData({
                provider,
                rawData: parsed,
                rowMsgId,
                rowSessionId: nonEmptyString(row.session_id),
                rowTimeCreated: row.time_created,
                directory: nonEmptyString(row.directory),
                parentId: nonEmptyString(row.parent_id),
                origin: src.origin,
                machineId: ctx.machineId,
                platform: ctx.platform,
                env: src.env,
                fallbackTimestampMs: stat.mtimeMs
              })
              if (rec) {
                dbRecords.push(rec)
                dbSessions.add(rec.sessionId)
              }
            }
          })

          if (malformedJson > 0) {
            dbWarnings.push(
              `Skipped ${malformedJson} malformed message JSON row(s) in ${path.basename(dbPath)}`
            )
          }

          dbMessageIdsByCanon.set(canon, msgIds)
          allRecords.push(...dbRecords)
          for (const sid of dbSessions) seenSessionIds.add(sid)
          for (const w of dbWarnings) {
            if (!warnings.includes(w)) warnings.push(w)
          }
          updatedCacheEntries[cacheKey] = {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            walMtimeMs,
            walSize,
            sessionCount: dbSessions.size,
            buckets: recordsToCompactBuckets(dbRecords, { splitBySession: true }),
            warnings: dbWarnings
          }
        } catch (err) {
          if (err instanceof SqliteBackendUnavailableError) {
            if (!warnings.includes(err.message)) warnings.push(err.message)
            sqliteUnavailable = true
            continue
          }
          warnings.push(
            `${label} DB parse failed (${path.basename(dbPath)}): ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }

      // Legacy OpenCode storage/message/**/*.json support (skipping message IDs already in opencode.db)
      const seenLegacyCanon = new Set<string>()
      for (const legacy of legacySources) {
        const dbFp = legacy.dbPath
          ? `${fileStatFingerprint(legacy.dbPath)}|${fileStatFingerprint(`${legacy.dbPath}-wal`)}`
          : 'no-db'
        const dbCanon = legacy.dbPath ? canonicalizeFilePath(legacy.dbPath, platform) : null

        const sessionDirStat = fingerprintLegacySessionDir(legacy.storageDir)
        let sessionMetaById: Map<string, LegacySessionMeta> | null = null
        const ensureSessionMetaById = () => {
          if (!sessionMetaById) {
            sessionMetaById = loadLegacySessionMetaMap(sessionDirStat.files)
          }
          return sessionMetaById
        }

        const ensureDbMessageIds = async (): Promise<Set<string>> => {
          if (!dbCanon || !legacy.dbPath || sqliteUnavailable) return new Set()
          let ids = dbMessageIdsByCanon.get(dbCanon)
          if (!ids) {
            try {
              ids = await readDbMessageIds(legacy.dbPath)
            } catch {
              ids = new Set()
            }
            dbMessageIdsByCanon.set(dbCanon, ids)
          }
          return ids
        }

        for (const msgPath of legacy.messageFiles) {
          const canon = canonicalizeFilePath(msgPath, platform)
          if (seenLegacyCanon.has(canon)) continue
          seenLegacyCanon.add(canon)

          let stat: fs.Stats
          try {
            stat = fs.statSync(msgPath)
          } catch {
            continue
          }

          const auxFingerprint = `${dbFp}|${sessionDirStat.fingerprint}`
          const cacheKey = `${provider}::legacy::${canon}`
          activeFileKeys.push(cacheKey)
          const cached = ctx.cache[cacheKey]
          if (
            cached &&
            cached.mtimeMs === stat.mtimeMs &&
            cached.size === stat.size &&
            (cached.auxFingerprint ?? '') === auxFingerprint
          ) {
            cachedBuckets.push(...cached.buckets)
            for (const b of cached.buckets) {
              for (const sid of b.sessionIds) seenSessionIds.add(sid)
            }
            continue
          }

          try {
            const parsed = asRecord(JSON.parse(fs.readFileSync(msgPath, 'utf8')))
            const msgId = nonEmptyString(parsed?.id) ?? path.basename(msgPath, '.json')
            const dbIds = await ensureDbMessageIds()
            if (!parsed || dbIds.has(msgId)) {
              updatedCacheEntries[cacheKey] = {
                mtimeMs: stat.mtimeMs,
                size: stat.size,
                auxFingerprint,
                sessionCount: 0,
                buckets: [],
                warnings: []
              }
              continue
            }

            const sessionId =
              nonEmptyString(parsed.sessionID) ?? path.basename(path.dirname(msgPath))
            const sMeta = ensureSessionMetaById().get(sessionId)
            const rec = parseOpenCodeMessageData({
              provider,
              rawData: parsed,
              rowMsgId: msgId,
              rowSessionId: sessionId,
              directory: sMeta?.directory,
              parentId: sMeta?.parentId,
              origin: legacy.src.origin,
              machineId: ctx.machineId,
              platform: ctx.platform,
              env: legacy.src.env,
              fallbackTimestampMs: stat.mtimeMs
            })

            const fileRecords = rec ? [rec] : []
            if (rec) {
              allRecords.push(rec)
              seenSessionIds.add(rec.sessionId)
            }
            updatedCacheEntries[cacheKey] = {
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              auxFingerprint,
              sessionCount: rec ? 1 : 0,
              buckets: recordsToCompactBuckets(fileRecords, { splitBySession: true }),
              warnings: []
            }
          } catch {
            // Skip unreadable or malformed legacy message JSON
          }
        }
      }

      return {
        provider,
        records: allRecords,
        cachedBuckets,
        updatedCacheEntries,
        activeFileKeys,
        pathHealth,
        fileCount: dbCandidatesByCanon.size + seenLegacyCanon.size,
        sessionCount: seenSessionIds.size,
        warnings
      }
    }
  }
}

export const opencodeAdapter: UsageAdapter = createOpenCodeLikeAdapter({
  provider: 'opencode',
  label: PROVIDER_LABELS.opencode,
  dbFileName: 'opencode.db',
  scanLegacyStorageJson: true
})

export const mimocodeAdapter: UsageAdapter = createOpenCodeLikeAdapter({
  provider: 'mimocode',
  label: PROVIDER_LABELS.mimocode,
  dbFileName: 'mimocode.db',
  scanLegacyStorageJson: false
})
