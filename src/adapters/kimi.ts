import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import type {
  AggregatedBucket,
  SourcePathHealth,
  UsageOrigin,
  UsageRecord
} from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type CachedFileEntry,
  type UsageAdapter,
  canonicalizeFilePath,
  fileStatFingerprint,
  inferProjectNameFromPath,
  recordsToCompactBuckets
} from './index.ts'

function md5Hex(input: string): string {
  return crypto.createHash('md5').update(input, 'utf8').digest('hex')
}

interface KimiRootMetadata {
  workDirByHash: Map<string, string>
  defaultModel: string
  fingerprint: string
}

function loadKimiRootMetadata(sessionsDir: string): KimiRootMetadata {
  const workDirByHash = new Map<string, string>()
  let defaultModel = 'kimi-for-coding'
  const kimiRoot = path.dirname(sessionsDir)

  const kimiJsonPath = path.join(kimiRoot, 'kimi.json')
  const configTomlPath = path.join(kimiRoot, 'config.toml')
  const fingerprint = `${fileStatFingerprint(kimiJsonPath)}|${fileStatFingerprint(configTomlPath)}`

  if (fs.existsSync(kimiJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(kimiJsonPath, 'utf8')) as {
        work_dirs?: { path?: string }[]
      }
      if (Array.isArray(parsed.work_dirs)) {
        for (const wd of parsed.work_dirs) {
          if (typeof wd?.path === 'string' && wd.path.trim()) {
            const p = wd.path.trim()
            workDirByHash.set(md5Hex(p), p)
            workDirByHash.set(md5Hex(p.replace(/\\/g, '/')), p)
            workDirByHash.set(md5Hex(p.toLowerCase()), p)
          }
        }
      }
    } catch {
      // Ignore malformed kimi.json
    }
  }

  if (fs.existsSync(configTomlPath)) {
    try {
      const content = fs.readFileSync(configTomlPath, 'utf8')
      const match = /^\s*default_model\s*=\s*["']([^"']+)["']/m.exec(content)
      if (match?.[1]) {
        const raw = match[1].trim()
        const slashIdx = raw.lastIndexOf('/')
        defaultModel = slashIdx >= 0 ? raw.slice(slashIdx + 1) : raw
      }
    } catch {
      // Ignore unreadable config.toml
    }
  }

  return { workDirByHash, defaultModel, fingerprint }
}

function walkKimiWireFiles(rootDir: string): string[] {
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
      } else if (ent.isFile() && ent.name === 'wire.jsonl') {
        out.push(full)
      }
    }
  }
  return out
}

function toNonNegInt(val: unknown): number {
  const n = typeof val === 'number' ? val : Number(val)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function parseKimiTimestampMs(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw)
    if (Number.isFinite(asNum)) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum)
    }
    const ms = Date.parse(raw)
    if (!Number.isNaN(ms)) return ms
  }
  return fallback
}

function readSiblingModelHint(sessionDir: string): string | undefined {
  const statePath = path.join(sessionDir, 'state.json')
  if (fs.existsSync(statePath)) {
    try {
      const st = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>
      if (typeof st.model === 'string' && st.model.trim()) return st.model.trim()
      if (st.config && typeof st.config === 'object') {
        const cfg = st.config as Record<string, unknown>
        if (typeof cfg.model === 'string' && cfg.model.trim()) return cfg.model.trim()
      }
    } catch {
      // Ignore
    }
  }
  return undefined
}

export async function parseKimiWireFile(options: {
  filePath: string
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  workDirByHash?: Map<string, string>
  defaultModel?: string
  fallbackTimestampMs: number
}): Promise<{ records: UsageRecord[]; sessionId: string; warnings: string[] }> {
  const warnings: string[] = []
  const sessionDir = path.dirname(options.filePath)
  const sessionId = path.basename(sessionDir)
  const workspaceHash = path.basename(path.dirname(sessionDir))
  const workspacePath = options.workDirByHash?.get(workspaceHash)
  let currentModel = readSiblingModelHint(sessionDir) || options.defaultModel || 'kimi-for-coding'

  const dedupedByKey = new Map<string, UsageRecord>()
  let fallbackOrdinal = 0
  let malformedLines = 0

  const stream = fs.createReadStream(options.filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })

  try {
    for await (const line of rl) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        malformedLines++
        continue
      }

      const msg = (obj.message && typeof obj.message === 'object'
        ? obj.message
        : null) as Record<string, unknown> | null
      if (!msg) continue

      const payload = (msg.payload && typeof msg.payload === 'object'
        ? msg.payload
        : null) as Record<string, unknown> | null
      if (!payload) continue

      if (typeof payload.model === 'string' && payload.model.trim()) {
        currentModel = payload.model.trim()
      }

      if (msg.type !== 'StatusUpdate') continue
      const usage = (payload.token_usage && typeof payload.token_usage === 'object'
        ? payload.token_usage
        : null) as Record<string, unknown> | null
      if (!usage) continue

      const inputTokens = toNonNegInt(usage.input_other)
      const cacheReadTokens = toNonNegInt(usage.input_cache_read)
      const cacheWriteTokens = toNonNegInt(usage.input_cache_creation)
      const outputTokens = toNonNegInt(usage.output)
      const reasoningTokens = toNonNegInt(usage.reasoning)

      if (
        inputTokens === 0 &&
        cacheReadTokens === 0 &&
        cacheWriteTokens === 0 &&
        outputTokens === 0 &&
        reasoningTokens === 0
      ) {
        continue
      }

      const messageId =
        typeof payload.message_id === 'string' && payload.message_id.trim()
          ? payload.message_id.trim()
          : `ord-${++fallbackOrdinal}`
      const dedupKey = `kimi:${sessionId}:${messageId}`
      const timestampMs = parseKimiTimestampMs(obj.timestamp, options.fallbackTimestampMs)

      dedupedByKey.set(dedupKey, {
        provider: 'kimi',
        origin: options.origin,
        machineId: options.machineId,
        platform: options.platform,
        env: options.env,
        sessionId,
        workspacePath,
        projectName: inferProjectNameFromPath(workspacePath),
        model: currentModel,
        timestampMs,
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        reasoningTokens,
        granularity: 'turn',
        dedupKey
      })
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  if (malformedLines > 0) {
    warnings.push(
      `Skipped ${malformedLines} malformed JSONL line(s) in Kimi session ${sessionId}`
    )
  }

  return {
    records: [...dedupedByKey.values()],
    sessionId,
    warnings
  }
}

export const kimiAdapter: UsageAdapter = {
  provider: 'kimi',
  label: 'Kimi CLI',

  async scan(ctx: AdapterScanContext): Promise<AdapterScanResult> {
    const allRecords: UsageRecord[] = []
    const cachedBuckets: AggregatedBucket[] = []
    const updatedCacheEntries: Record<string, CachedFileEntry> = {}
    const activeFileKeys: string[] = []
    const pathHealth: SourcePathHealth[] = []
    const warnings: string[] = []
    const seenSessionIds = new Set<string>()
    const platform = ctx.platform as NodeJS.Platform

    const candidatesByCanon = new Map<
      string,
      { filePath: string; src: (typeof ctx.sources)[number]; rootMeta: KimiRootMetadata }
    >()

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

      const rootMeta = loadKimiRootMetadata(src.path)
      const files = walkKimiWireFiles(src.path)
      pathHealth.push({
        id: src.id,
        path: src.path,
        label: src.label,
        env: src.env,
        origin: src.origin,
        exists: true,
        custom: src.custom,
        fileCount: files.length
      })

      for (const filePath of files) {
        const canon = canonicalizeFilePath(filePath, platform)
        if (!candidatesByCanon.has(canon)) {
          candidatesByCanon.set(canon, { filePath, src, rootMeta })
        }
      }
    }

    const fileCount = candidatesByCanon.size

    for (const [canon, { filePath, src, rootMeta }] of candidatesByCanon.entries()) {
      let stat: fs.Stats
      try {
        stat = fs.statSync(filePath)
      } catch {
        continue
      }

      const stateFp = fileStatFingerprint(path.join(path.dirname(filePath), 'state.json'))
      const auxFingerprint = `${rootMeta.fingerprint}|${stateFp}`

      const cacheKey = `kimi::${canon}`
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
        for (const w of cached.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        continue
      }

      try {
        const parsed = await parseKimiWireFile({
          filePath,
          origin: src.origin,
          machineId: ctx.machineId,
          platform: ctx.platform,
          env: src.env,
          workDirByHash: rootMeta.workDirByHash,
          defaultModel: rootMeta.defaultModel,
          fallbackTimestampMs: stat.mtimeMs
        })
        allRecords.push(...parsed.records)
        if (parsed.records.length > 0) seenSessionIds.add(parsed.sessionId)
        for (const w of parsed.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        updatedCacheEntries[cacheKey] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          auxFingerprint,
          sessionCount: parsed.records.length > 0 ? 1 : 0,
          buckets: recordsToCompactBuckets(parsed.records, { splitBySession: true }),
          warnings: parsed.warnings
        }
      } catch (err) {
        warnings.push(
          `Kimi wire.jsonl parse failed (${path.basename(path.dirname(filePath))}): ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    return {
      provider: 'kimi',
      records: allRecords,
      cachedBuckets,
      updatedCacheEntries,
      activeFileKeys,
      pathHealth,
      fileCount,
      sessionCount: seenSessionIds.size,
      warnings
    }
  }
}
