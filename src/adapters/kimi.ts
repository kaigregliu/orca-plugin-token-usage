import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { PROVIDER_LABELS } from '../providers.ts'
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
  asRecord,
  canonicalizeFilePath,
  fileStatFingerprint,
  inferProjectNameFromPath,
  nonEmptyString,
  parseTimestampMs,
  recordsToCompactBuckets,
  toNonNegInt
} from './index.ts'

function md5Hex(input: string): string {
  return crypto.createHash('md5').update(input, 'utf8').digest('hex')
}

interface KimiRootMetadata {
  workDirByHash: Map<string, string>
  defaultModel: string
  fingerprint: string
}

interface KimiSessionState {
  id?: string
  cwd?: string
  model?: string
  version?: number
}

interface KimiWireLayout {
  isV2AgentLayout: boolean
  sessionDir: string
  workspaceHashDir: string
  statePath: string
  agentIdFromDir?: string
}

function resolveKimiWireLayout(filePath: string): KimiWireLayout {
  const immediateDir = path.dirname(filePath)
  const grandParentDir = path.dirname(immediateDir)
  if (path.basename(grandParentDir).toLowerCase() === 'agents') {
    const sessionDir = path.dirname(grandParentDir)
    return {
      isV2AgentLayout: true,
      sessionDir,
      workspaceHashDir: path.basename(path.dirname(sessionDir)),
      statePath: path.join(sessionDir, 'state.json'),
      agentIdFromDir: path.basename(immediateDir)
    }
  }
  return {
    isV2AgentLayout: false,
    sessionDir: immediateDir,
    workspaceHashDir: path.basename(grandParentDir),
    statePath: path.join(immediateDir, 'state.json')
  }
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
      const parsed = asRecord(JSON.parse(fs.readFileSync(kimiJsonPath, 'utf8')))
      const workDirs = Array.isArray(parsed?.work_dirs) ? parsed.work_dirs : []
      for (const item of workDirs) {
        const wd = asRecord(item)
        const p = nonEmptyString(wd?.path)
        if (p) {
          workDirByHash.set(md5Hex(p), p)
          workDirByHash.set(md5Hex(p.replace(/\\/g, '/')), p)
          workDirByHash.set(md5Hex(p.toLowerCase()), p)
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
  try {
    if (fs.statSync(rootDir).isFile()) {
      return path.basename(rootDir) === 'wire.jsonl' ? [rootDir] : []
    }
  } catch {
    return []
  }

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

function readKimiSessionState(statePath: string): KimiSessionState {
  if (!fs.existsSync(statePath)) return {}
  try {
    const st = asRecord(JSON.parse(fs.readFileSync(statePath, 'utf8')))
    if (!st) return {}
    const cfg = asRecord(st.config)
    return {
      id: nonEmptyString(st.id),
      cwd: nonEmptyString(st.cwd),
      model: nonEmptyString(st.model) ?? nonEmptyString(cfg?.model),
      version: typeof st.version === 'number' && Number.isFinite(st.version) ? st.version : undefined
    }
  } catch {
    return {}
  }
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
}): Promise<{
  records: UsageRecord[]
  sessionId: string
  sessionIds: string[]
  warnings: string[]
}> {
  const warnings: string[] = []
  const layout = resolveKimiWireLayout(options.filePath)
  const state = readKimiSessionState(layout.statePath)

  const baseSessionId = state.id ?? path.basename(layout.sessionDir)
  const workspacePath = state.cwd ?? options.workDirByHash?.get(layout.workspaceHashDir)
  let currentModel = state.model ?? options.defaultModel ?? 'kimi-for-coding'
  let boundModel: string | undefined

  const dedupedByKey = new Map<string, UsageRecord>()
  const sessionIdSet = new Set<string>()
  let v1FallbackOrdinal = 0
  let v2Ordinal = 0
  let malformedLines = 0

  const stream = fs.createReadStream(options.filePath, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })

  try {
    for await (const line of rl) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let obj: Record<string, unknown> | null
      try {
        obj = asRecord(JSON.parse(trimmed))
      } catch {
        malformedLines++
        continue
      }
      if (!obj) continue

      // Kimi Code v2: profile.bind provides fallback modelAlias for subsequent usage.record lines
      if (obj.type === 'profile.bind') {
        const alias = nonEmptyString(obj.model) ?? nonEmptyString(obj.modelAlias)
        if (alias) boundModel = alias
        continue
      }

      // Kimi Code v2: usage.record (both usageScope "turn" and "session" are additive LLM calls)
      if (obj.type === 'usage.record') {
        const usage = asRecord(obj.usage)
        if (!usage) continue

        const inputTokens = toNonNegInt(usage.inputOther ?? usage.input_other)
        const cacheReadTokens = toNonNegInt(usage.inputCacheRead ?? usage.input_cache_read)
        const cacheWriteTokens = toNonNegInt(
          usage.inputCacheCreation ?? usage.input_cache_creation
        )
        const outputTokens = toNonNegInt(usage.output)
        const reasoningTokens = toNonNegInt(usage.reasoning)

        if (
          inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens + reasoningTokens ===
          0
        ) {
          continue
        }

        const agentId = nonEmptyString(obj.agentId) ?? layout.agentIdFromDir
        const isSubagent = Boolean(agentId && agentId !== 'main')
        const recordSessionId = isSubagent ? `${baseSessionId}:${agentId}` : baseSessionId
        const parentSessionId = isSubagent ? baseSessionId : undefined
        const model = nonEmptyString(obj.model) ?? boundModel ?? currentModel
        const timestampMs = parseTimestampMs(
          obj.time ?? obj.timestamp,
          options.fallbackTimestampMs
        )

        const explicitId = nonEmptyString(obj.message_id) ?? nonEmptyString(obj.id)
        const dedupKey = `kimi:v2:${recordSessionId}:${explicitId ?? `u:${++v2Ordinal}`}`

        sessionIdSet.add(recordSessionId)
        dedupedByKey.set(dedupKey, {
          provider: 'kimi',
          origin: options.origin,
          machineId: options.machineId,
          platform: options.platform,
          env: options.env,
          sessionId: recordSessionId,
          ...(parentSessionId ? { parentSessionId } : {}),
          workspacePath,
          projectName: inferProjectNameFromPath(workspacePath),
          model,
          timestampMs,
          inputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          outputTokens,
          reasoningTokens,
          granularity: 'turn',
          dedupKey
        })
        continue
      }

      // Legacy Kimi CLI v1: StatusUpdate inside message.payload
      const msg = asRecord(obj.message)
      if (!msg) continue

      const payload = asRecord(msg.payload)
      if (!payload) continue

      const payloadModel = nonEmptyString(payload.model)
      if (payloadModel) {
        currentModel = payloadModel
      }

      if (msg.type !== 'StatusUpdate') continue
      const usage = asRecord(payload.token_usage)
      if (!usage) continue

      const inputTokens = toNonNegInt(usage.input_other)
      const cacheReadTokens = toNonNegInt(usage.input_cache_read)
      const cacheWriteTokens = toNonNegInt(usage.input_cache_creation)
      const outputTokens = toNonNegInt(usage.output)
      const reasoningTokens = toNonNegInt(usage.reasoning)

      if (
        inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens + reasoningTokens ===
        0
      ) {
        continue
      }

      const messageId = nonEmptyString(payload.message_id) ?? `ord-${++v1FallbackOrdinal}`
      const dedupKey = `kimi:${baseSessionId}:${messageId}`
      const timestampMs = parseTimestampMs(obj.timestamp, options.fallbackTimestampMs)

      sessionIdSet.add(baseSessionId)
      dedupedByKey.set(dedupKey, {
        provider: 'kimi',
        origin: options.origin,
        machineId: options.machineId,
        platform: options.platform,
        env: options.env,
        sessionId: baseSessionId,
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
      `Skipped ${malformedLines} malformed JSONL line(s) in Kimi session ${baseSessionId}`
    )
  }

  return {
    records: [...dedupedByKey.values()],
    sessionId: baseSessionId,
    sessionIds: [...sessionIdSet],
    warnings
  }
}

export const kimiAdapter: UsageAdapter = {
  provider: 'kimi',
  label: PROVIDER_LABELS.kimi,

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

      const layout = resolveKimiWireLayout(filePath)
      const stateFp = fileStatFingerprint(layout.statePath)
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
        for (const sid of parsed.sessionIds) seenSessionIds.add(sid)
        for (const w of parsed.warnings) {
          if (!warnings.includes(w)) warnings.push(w)
        }
        updatedCacheEntries[cacheKey] = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          auxFingerprint,
          sessionCount: parsed.sessionIds.length,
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
