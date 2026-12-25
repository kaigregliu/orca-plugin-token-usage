import fs from 'node:fs'
import path from 'node:path'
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

export type ClineFamilyProvider = 'cline' | 'roocode' | 'kilocode'

export interface TaskHistoryMeta {
  workspacePath?: string
  model?: string
  ts?: number
}

interface TaskHistoryBundle {
  byTaskId: Map<string, TaskHistoryMeta>
  fingerprint: string
}

function resolveTaskHistoryPath(rootPath: string): string | null {
  try {
    const st = fs.statSync(rootPath)
    if (st.isFile()) {
      const taskDir = path.dirname(rootPath)
      const tasksDir = path.dirname(taskDir)
      if (path.basename(tasksDir).toLowerCase() === 'tasks') {
        return path.join(path.dirname(tasksDir), 'state', 'taskHistory.json')
      }
      return null
    }
  } catch {
    return null
  }

  if (path.basename(rootPath).toLowerCase() === 'tasks') {
    return path.join(path.dirname(rootPath), 'state', 'taskHistory.json')
  }
  return path.join(rootPath, 'state', 'taskHistory.json')
}

function loadTaskHistory(rootPath: string): TaskHistoryBundle {
  const byTaskId = new Map<string, TaskHistoryMeta>()
  const historyPath = resolveTaskHistoryPath(rootPath)
  if (!historyPath || !fs.existsSync(historyPath)) {
    return { byTaskId, fingerprint: '0:0' }
  }

  const fingerprint = fileStatFingerprint(historyPath)
  try {
    const parsed = JSON.parse(fs.readFileSync(historyPath, 'utf8')) as unknown
    if (!Array.isArray(parsed)) return { byTaskId, fingerprint }

    for (const raw of parsed) {
      const item = asRecord(raw)
      if (!item) continue
      const id =
        nonEmptyString(item.id) ??
        (typeof item.id === 'number' && Number.isFinite(item.id) ? String(item.id) : undefined)
      if (!id) continue
      const workspacePath =
        nonEmptyString(item.workspace) ??
        nonEmptyString(item.cwd) ??
        nonEmptyString(item.cwdOnTaskInitialization) ??
        nonEmptyString(item.workspacePath)
      const model = nonEmptyString(item.model) ?? nonEmptyString(item.modelId)
      const ts =
        typeof item.ts === 'number' && Number.isFinite(item.ts) && item.ts > 0
          ? item.ts
          : undefined
      byTaskId.set(id, {
        ...(workspacePath ? { workspacePath } : {}),
        ...(model ? { model } : {}),
        ...(ts !== undefined ? { ts } : {})
      })
    }
  } catch {
    // Ignore malformed taskHistory.json
  }

  return { byTaskId, fingerprint }
}

function walkClineUiMessageFiles(rootPath: string): string[] {
  try {
    const st = fs.statSync(rootPath)
    if (st.isFile()) {
      return path.basename(rootPath).toLowerCase().endsWith('.json') ? [rootPath] : []
    }
  } catch {
    return []
  }

  const tasksSubdir = path.join(rootPath, 'tasks')
  const scanRoot = fs.existsSync(tasksSubdir) ? tasksSubdir : rootPath

  const out: string[] = []
  const stack = [scanRoot]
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
      } else if (ent.isFile() && ent.name === 'ui_messages.json') {
        out.push(full)
      }
    }
  }
  return out
}

interface TaskModelUsageEntry {
  ts: number
  modelId: string
}

function loadTaskMetadataModels(taskDir: string): TaskModelUsageEntry[] {
  const metaPath = path.join(taskDir, 'task_metadata.json')
  if (!fs.existsSync(metaPath)) return []
  try {
    const parsed = asRecord(JSON.parse(fs.readFileSync(metaPath, 'utf8')))
    if (!parsed || !Array.isArray(parsed.model_usage)) return []
    const entries: TaskModelUsageEntry[] = []
    for (const item of parsed.model_usage) {
      const rec = asRecord(item)
      if (!rec) continue
      const modelId = nonEmptyString(rec.model_id) ?? nonEmptyString(rec.modelId)
      if (!modelId) continue
      const ts = parseTimestampMs(rec.ts, 0)
      entries.push({ ts, modelId })
    }
    entries.sort((a, b) => a.ts - b.ts)
    return entries
  } catch {
    return []
  }
}

function resolveModelFromTaskMetadata(
  entries: readonly TaskModelUsageEntry[],
  requestTsMs: number
): string | undefined {
  if (entries.length === 0) return undefined
  let best: string | undefined
  for (const e of entries) {
    if (e.ts <= requestTsMs) {
      best = e.modelId
    } else {
      break
    }
  }
  return best ?? entries[entries.length - 1]?.modelId
}

export function parseClineUiMessagesFile(options: {
  provider: ClineFamilyProvider
  filePath: string
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  taskHistoryById?: Map<string, TaskHistoryMeta>
  fallbackTimestampMs: number
}): { records: UsageRecord[]; taskId: string; warnings: string[] } {
  const warnings: string[] = []
  const records: UsageRecord[] = []
  const taskDir = path.dirname(options.filePath)
  const taskId = path.basename(taskDir) || 'unknown-task'
  const taskMeta = options.taskHistoryById?.get(taskId)
  const taskMetadataModels = loadTaskMetadataModels(taskDir)

  let rawArr: unknown
  try {
    rawArr = JSON.parse(fs.readFileSync(options.filePath, 'utf8')) as unknown
  } catch (err) {
    warnings.push(
      `${PROVIDER_LABELS[options.provider]} ui_messages.json parse failed (${taskId}): ${err instanceof Error ? err.message : String(err)}`
    )
    return { records, taskId, warnings }
  }
  if (!Array.isArray(rawArr)) {
    return { records, taskId, warnings }
  }

  for (let idx = 0; idx < rawArr.length; idx++) {
    const entry = asRecord(rawArr[idx])
    if (!entry || entry.say !== 'api_req_started') continue

    let info: Record<string, unknown> | null = null
    if (typeof entry.text === 'string') {
      const trimmed = entry.text.trim()
      if (!trimmed || !trimmed.startsWith('{')) continue
      try {
        info = asRecord(JSON.parse(trimmed))
      } catch {
        continue
      }
    } else {
      info = asRecord(entry.text)
    }
    if (!info) continue

    const rawTokensIn = toNonNegInt(info.tokensIn)
    const outputTokens = toNonNegInt(info.tokensOut)
    const cacheReadTokens = toNonNegInt(info.cacheReads)
    const cacheWriteTokens = toNonNegInt(info.cacheWrites)
    const reasoningTokens = toNonNegInt(info.reasoningTokens)

    if (
      rawTokensIn + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens ===
      0
    ) {
      continue
    }

    const apiProtocol = nonEmptyString(info.apiProtocol)?.toLowerCase()
    const rawTotal = typeof info.totalTokens === 'number' ? info.totalTokens : undefined
    const isOpenAiInclusive =
      apiProtocol === 'openai' ||
      (rawTotal !== undefined &&
        rawTokensIn + outputTokens === rawTotal &&
        cacheReadTokens > 0 &&
        rawTokensIn >= cacheReadTokens)
    const inputTokens = isOpenAiInclusive
      ? Math.max(0, rawTokensIn - cacheReadTokens)
      : rawTokensIn

    const timestampMs = parseTimestampMs(entry.ts ?? taskMeta?.ts, options.fallbackTimestampMs)
    const model =
      nonEmptyString(info.model) ??
      nonEmptyString(info.modelId) ??
      resolveModelFromTaskMetadata(taskMetadataModels, timestampMs) ??
      taskMeta?.model ??
      `${options.provider}-unknown`
    const workspacePath =
      nonEmptyString(info.workspace) ?? nonEmptyString(info.cwd) ?? taskMeta?.workspacePath
    const tsKey =
      typeof entry.ts === 'number' && Number.isFinite(entry.ts)
        ? String(entry.ts)
        : nonEmptyString(entry.ts) ?? String(idx)

    records.push({
      provider: options.provider,
      origin: options.origin,
      machineId: options.machineId,
      platform: options.platform,
      env: options.env,
      sessionId: taskId,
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
      dedupKey: `${options.provider}:${taskId}:${tsKey}`
    })
  }

  return { records, taskId, warnings }
}

export function createClineFamilyAdapter(config: {
  provider: ClineFamilyProvider
  label: string
}): UsageAdapter {
  const { provider, label } = config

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

      const candidatesByCanon = new Map<
        string,
        {
          filePath: string
          src: (typeof ctx.sources)[number]
          taskHistory: TaskHistoryBundle
        }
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

        const taskHistory = loadTaskHistory(src.path)
        const files = walkClineUiMessageFiles(src.path)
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
            candidatesByCanon.set(canon, { filePath, src, taskHistory })
          }
        }
      }

      const fileCount = candidatesByCanon.size

      for (const [canon, { filePath, src, taskHistory }] of candidatesByCanon.entries()) {
        let stat: fs.Stats
        try {
          stat = fs.statSync(filePath)
        } catch {
          continue
        }

        const taskMetaFp = fileStatFingerprint(
          path.join(path.dirname(filePath), 'task_metadata.json')
        )
        const auxFingerprint = `${taskHistory.fingerprint}|${taskMetaFp}`
        const cacheKey = `${provider}::${canon}`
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

        const parsed = parseClineUiMessagesFile({
          provider,
          filePath,
          origin: src.origin,
          machineId: ctx.machineId,
          platform: ctx.platform,
          env: src.env,
          taskHistoryById: taskHistory.byTaskId,
          fallbackTimestampMs: stat.mtimeMs
        })
        allRecords.push(...parsed.records)
        if (parsed.records.length > 0) seenSessionIds.add(parsed.taskId)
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
      }

      return {
        provider,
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
}

export const clineAdapter: UsageAdapter = createClineFamilyAdapter({
  provider: 'cline',
  label: PROVIDER_LABELS.cline
})

export const roocodeAdapter: UsageAdapter = createClineFamilyAdapter({
  provider: 'roocode',
  label: PROVIDER_LABELS.roocode
})

export const kilocodeAdapter: UsageAdapter = createClineFamilyAdapter({
  provider: 'kilocode',
  label: PROVIDER_LABELS.kilocode
})
