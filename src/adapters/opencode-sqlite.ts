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
  buildFileCacheKey,
  canonicalizeFilePath,
  fileStatFingerprint,
  getTableColumns,
  hasAnyTokens,
  inferProjectNameFromPath,
  nonEmptyString,
  parseFirstTimestampMs,
  readWalStats,
  recordsToCompactBuckets,
  resolveSqliteDbPath,
  toNonNegInt,
  walkFiles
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

  const cacheObj = asRecord(tokens.cache)
  const counts = {
    inputTokens: toNonNegInt(tokens.input),
    cacheReadTokens: cacheObj ? toNonNegInt(cacheObj.read) : 0,
    cacheWriteTokens: cacheObj ? toNonNegInt(cacheObj.write) : 0,
    outputTokens: toNonNegInt(tokens.output),
    reasoningTokens: toNonNegInt(tokens.reasoning)
  }

  if (!hasAnyTokens(counts)) {
    return null
  }

  const msgId = args.rowMsgId ?? nonEmptyString(args.rawData.id)
  if (!msgId) return null
  const sessionId =
    args.rowSessionId ?? nonEmptyString(args.rawData.sessionID) ?? 'unknown'
  const timeObj = asRecord(args.rawData.time)
  const timestampMs = parseFirstTimestampMs(
    [timeObj?.completed, timeObj?.created, args.rowTimeCreated],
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
    ...counts,
    granularity: 'turn',
    dedupKey: `${args.provider}:${sessionId}:${msgId}`
  }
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
  const files = walkFiles(sessionDir, (name) => name.endsWith('.json'))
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
    const mCols = getTableColumns(db, 'message')
    if (!mCols.has('id')) return
    const rows = db.all<{ id?: unknown }>('SELECT id FROM message')
    for (const r of rows) {
      const id = nonEmptyString(r.id)
      if (id) ids.add(id)
    }
  })
  return ids
}

function legacySessionMetaFingerprint(meta?: LegacySessionMeta): string {
  if (!meta) return ''
  return `${meta.directory ?? ''}|${meta.parentId ?? ''}`
}

function encodeLegacyMessageAux(
  msgId: string,
  sessionId: string,
  inDb: boolean,
  sMeta?: LegacySessionMeta
): string {
  return JSON.stringify([msgId, sessionId, inDb ? 1 : 0, legacySessionMetaFingerprint(sMeta)])
}

function decodeLegacyMessageAux(
  aux?: string
): { msgId: string; sessionId: string; inDb: boolean; sessionMetaFp: string } | null {
  if (!aux || !aux.startsWith('[')) return null
  try {
    const parsed = JSON.parse(aux) as unknown
    if (
      Array.isArray(parsed) &&
      parsed.length === 4 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      (parsed[2] === 0 || parsed[2] === 1) &&
      typeof parsed[3] === 'string'
    ) {
      return {
        msgId: parsed[0],
        sessionId: parsed[1],
        inDb: parsed[2] === 1,
        sessionMetaFp: parsed[3]
      }
    }
  } catch {
    // Legacy v1 aux fingerprint string -> force re-parse once
  }
  return null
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
      const pushWarning = (w: string) => {
        if (!warnings.includes(w)) warnings.push(w)
      }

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
          const messageFiles = walkFiles(msgDir, (name) => name.endsWith('.json'))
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

      const dbMessageIdsByCanon = new Map<string, Set<string> | null>()
      let sqliteUnavailable = false

      for (const [canon, { dbPath, src }] of dbCandidatesByCanon.entries()) {
        let stat: fs.Stats
        try {
          stat = fs.statSync(dbPath)
        } catch {
          continue
        }
        const { walMtimeMs, walSize } = readWalStats(dbPath)
        const cacheKey = buildFileCacheKey(provider, src.origin, src.env, canon)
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
            pushWarning(w)
          }
          continue
        }

        if (sqliteUnavailable) {
          dbMessageIdsByCanon.set(canon, null)
          continue
        }

        try {
          const dbRecords: UsageRecord[] = []
          const dbWarnings: string[] = []
          const msgIds = new Set<string>()
          const dbSessions = new Set<string>()
          let malformedJson = 0

          await withReadOnlySqlite(dbPath, (db) => {
            if (!db.hasTable('message')) return
            const mCols = getTableColumns(db, 'message')
            if (!mCols.has('data')) return
            const hasSession = db.hasTable('session')
            const sCols = hasSession ? getTableColumns(db, 'session') : new Set<string>()
            const canJoinSession = hasSession && sCols.has('id') && mCols.has('session_id')
            const selectParts = [
              mCols.has('id') ? 'm.id AS id' : 'NULL AS id',
              mCols.has('session_id') ? 'm.session_id AS session_id' : 'NULL AS session_id',
              mCols.has('time_created') ? 'm.time_created AS time_created' : 'NULL AS time_created',
              'm.data AS data',
              ...(canJoinSession
                ? [
                    sCols.has('directory') ? 's.directory AS directory' : 'NULL AS directory',
                    sCols.has('parent_id') ? 's.parent_id AS parent_id' : 'NULL AS parent_id'
                  ]
                : ['NULL AS directory', 'NULL AS parent_id'])
            ]
            const fromClause = canJoinSession
              ? 'FROM message m LEFT JOIN session s ON s.id = m.session_id'
              : 'FROM message m'
            const rows = db.all<{
              id?: unknown
              session_id?: unknown
              time_created?: unknown
              data?: unknown
              directory?: unknown
              parent_id?: unknown
            }>(`SELECT ${selectParts.join(', ')} ${fromClause}`)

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
            pushWarning(w)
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
          dbMessageIdsByCanon.set(canon, null)
          if (err instanceof SqliteBackendUnavailableError) {
            pushWarning(err.message)
            sqliteUnavailable = true
            continue
          }
          pushWarning(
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
        const rootFp = `${dbFp}|${sessionDirStat.fingerprint}`
        const storageCanon = canonicalizeFilePath(legacy.storageDir, platform)
        const legacyRootKey = `opencode-leg-root::${provider}::${legacy.src.origin}::${legacy.src.env}::${storageCanon}`
        activeFileKeys.push(legacyRootKey)
        const prevRoot = ctx.cache[legacyRootKey]
        const rootChanged = !prevRoot || (prevRoot.auxFingerprint ?? '') !== rootFp
        let rootReadHadError = false

        let sessionMetaById: Map<string, LegacySessionMeta> | null = null
        const ensureSessionMetaById = () => {
          if (!sessionMetaById) {
            sessionMetaById = loadLegacySessionMetaMap(sessionDirStat.files)
          }
          return sessionMetaById
        }

        const ensureDbMessageIds = async (): Promise<Set<string> | null> => {
          if (!dbCanon || !legacy.dbPath) return new Set()
          if (dbMessageIdsByCanon.has(dbCanon)) {
            const existing = dbMessageIdsByCanon.get(dbCanon) ?? null
            if (existing === null) rootReadHadError = true
            return existing
          }
          if (sqliteUnavailable) {
            dbMessageIdsByCanon.set(dbCanon, null)
            rootReadHadError = true
            return null
          }
          try {
            const ids = await readDbMessageIds(legacy.dbPath)
            dbMessageIdsByCanon.set(dbCanon, ids)
            return ids
          } catch (err) {
            dbMessageIdsByCanon.set(dbCanon, null)
            rootReadHadError = true
            if (err instanceof SqliteBackendUnavailableError) {
              pushWarning(err.message)
              sqliteUnavailable = true
            } else {
              pushWarning(
                `${label} legacy dedup skipped (${path.basename(legacy.dbPath)}): ${err instanceof Error ? err.message : String(err)}`
              )
            }
            return null
          }
        }

        for (const msgPath of legacy.messageFiles) {
          const canon = canonicalizeFilePath(msgPath, platform)
          if (seenLegacyCanon.has(canon)) continue
          seenLegacyCanon.add(canon)

          let stat: fs.Stats
          try {
            stat = fs.statSync(msgPath)
          } catch {
            rootReadHadError = true
            continue
          }

          const cacheKey = buildFileCacheKey(
            provider,
            legacy.src.origin,
            legacy.src.env,
            canon
          )
          activeFileKeys.push(cacheKey)
          const cached = ctx.cache[cacheKey]
          const fileStatsMatch =
            Boolean(cached) &&
            cached!.mtimeMs === stat.mtimeMs &&
            cached!.size === stat.size

          // Level 1 fast path: file unchanged AND root (opencode.db + storage/session) unchanged
          if (fileStatsMatch && !rootChanged && decodeLegacyMessageAux(cached!.auxFingerprint) !== null) {
            cachedBuckets.push(...cached!.buckets)
            for (const b of cached!.buckets) {
              for (const sid of b.sessionIds) seenSessionIds.add(sid)
            }
            continue
          }

          try {
            const dbIds = await ensureDbMessageIds()
            if (dbIds === null) {
              rootReadHadError = true
              if (legacy.dbPath) {
                pushWarning(
                  `Skipped uncached legacy ${label} JSON files because ${path.basename(legacy.dbPath)} could not be read for deduplication`
                )
              }
              continue
            }

            // Level 2 per-message check: when opencode.db or another session changed, avoid re-parsing
            // historical message JSONs whose own DB-dedup state and session metadata did not change
            if (fileStatsMatch) {
              const prevMeta = decodeLegacyMessageAux(cached!.auxFingerprint)
              if (prevMeta) {
                const nowInDb = dbIds.has(prevMeta.msgId)
                const nowSessionMetaFp = legacySessionMetaFingerprint(
                  ensureSessionMetaById().get(prevMeta.sessionId)
                )
                if (
                  nowInDb === prevMeta.inDb &&
                  nowSessionMetaFp === prevMeta.sessionMetaFp
                ) {
                  cachedBuckets.push(...cached!.buckets)
                  for (const b of cached!.buckets) {
                    for (const sid of b.sessionIds) seenSessionIds.add(sid)
                  }
                  continue
                }
              }
            }

            const parsed = asRecord(JSON.parse(fs.readFileSync(msgPath, 'utf8')))
            const msgId = nonEmptyString(parsed?.id) ?? path.basename(msgPath, '.json')
            const sessionId =
              nonEmptyString(parsed?.sessionID) ?? path.basename(path.dirname(msgPath))
            const sMeta = ensureSessionMetaById().get(sessionId)
            const inDb = dbIds.has(msgId)
            const perMsgAux = encodeLegacyMessageAux(msgId, sessionId, inDb, sMeta)

            if (!parsed || inDb) {
              updatedCacheEntries[cacheKey] = {
                mtimeMs: stat.mtimeMs,
                size: stat.size,
                auxFingerprint: perMsgAux,
                sessionCount: 0,
                buckets: [],
                warnings: []
              }
              continue
            }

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
              auxFingerprint: perMsgAux,
              sessionCount: rec ? 1 : 0,
              buckets: recordsToCompactBuckets(fileRecords, { splitBySession: true }),
              warnings: []
            }
          } catch {
            // Skip unreadable or malformed legacy message JSON, and defer root commit so next scan revalidates
            rootReadHadError = true
          }
        }

        if (rootChanged && !rootReadHadError) {
          updatedCacheEntries[legacyRootKey] = {
            mtimeMs: 0,
            size: 0,
            auxFingerprint: rootFp,
            sessionCount: 0,
            buckets: [],
            warnings: []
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
