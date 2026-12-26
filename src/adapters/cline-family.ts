import fs from 'node:fs'
import path from 'node:path'
import { PROVIDER_LABELS } from '../providers.ts'
import type { UsageOrigin, UsageRecord } from '../types.ts'
import {
  type AdapterScanContext,
  type AdapterScanResult,
  type UsageAdapter,
  asRecord,
  fileStatFingerprint,
  hasAnyTokens,
  inferProjectNameFromPath,
  nonEmptyString,
  normalizeInclusiveUsage,
  parseFirstTimestampMs,
  parseTimestampMs,
  scanSingleFileSources,
  toNonNegInt,
  walkFiles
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
        return path.resolve(taskDir, '..', '..', 'state', 'taskHistory.json')
      }
      const fallback = path.resolve(taskDir, '..', '..', 'state', 'taskHistory.json')
      return fs.existsSync(fallback) ? fallback : null
    }
  } catch {
    return null
  }

  if (path.basename(rootPath).toLowerCase() === 'tasks') {
    return path.join(path.dirname(rootPath), 'state', 'taskHistory.json')
  }
  if (path.basename(path.dirname(rootPath)).toLowerCase() === 'tasks') {
    return path.resolve(rootPath, '..', '..', 'state', 'taskHistory.json')
  }
  const direct = path.join(rootPath, 'state', 'taskHistory.json')
  if (fs.existsSync(direct)) return direct
  const fromTaskDir = path.resolve(rootPath, '..', '..', 'state', 'taskHistory.json')
  return fs.existsSync(fromTaskDir) ? fromTaskDir : direct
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

function discoverClineUiMessageFiles(rootPath: string): string[] {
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
  return walkFiles(scanRoot, (name) => name === 'ui_messages.json')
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
  return best ?? entries[0]?.modelId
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
    const rawTokensOut = toNonNegInt(info.tokensOut)
    const cacheReadTokens = toNonNegInt(info.cacheReads)
    const cacheWriteTokens = toNonNegInt(info.cacheWrites)
    const reasoningTokens = toNonNegInt(info.reasoningTokens)
    const rawTotal = toNonNegInt(info.totalTokens)
    const apiProtocol = nonEmptyString(info.apiProtocol)?.toLowerCase()

    const counts =
      rawTotal > 0
        ? normalizeInclusiveUsage({
            inputTokens: rawTokensIn,
            outputTokens: rawTokensOut,
            cacheReadTokens,
            cacheWriteTokens,
            reasoningTokens,
            totalTokens: rawTotal
          })
        : apiProtocol === 'openai'
          ? {
              inputTokens:
                rawTokensIn >= cacheReadTokens + cacheWriteTokens
                  ? rawTokensIn - cacheReadTokens - cacheWriteTokens
                  : Math.max(0, rawTokensIn - cacheReadTokens),
              cacheReadTokens,
              cacheWriteTokens,
              outputTokens: rawTokensOut,
              reasoningTokens
            }
          : {
              inputTokens: rawTokensIn,
              cacheReadTokens,
              cacheWriteTokens,
              outputTokens: rawTokensOut,
              reasoningTokens
            }

    if (!hasAnyTokens(counts)) continue

    const timestampMs = parseFirstTimestampMs(
      [entry.ts, taskMeta?.ts],
      options.fallbackTimestampMs
    )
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
      ...counts,
      granularity: 'turn',
      dedupKey: `${options.provider}:${taskId}:${tsKey}`
    })
  }

  return { records, taskId, warnings }
}

function taskHistoryEntryFingerprint(meta?: TaskHistoryMeta): string {
  if (!meta) return ''
  return `${meta.workspacePath ?? ''}|${meta.model ?? ''}|${meta.ts ?? ''}`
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
      const taskHistoryCache = new Map<string, TaskHistoryBundle>()
      const getTaskHistory = (rootPath: string): TaskHistoryBundle => {
        let bundle = taskHistoryCache.get(rootPath)
        if (!bundle) {
          bundle = loadTaskHistory(rootPath)
          taskHistoryCache.set(rootPath, bundle)
        }
        return bundle
      }

      return scanSingleFileSources({
        provider,
        ctx,
        discoverFiles: (src) => discoverClineUiMessageFiles(src.path),
        getAuxFingerprint: (src, filePath) => {
          const taskHistory = getTaskHistory(src.path)
          const taskDir = path.dirname(filePath)
          const taskId = path.basename(taskDir) || 'unknown-task'
          const taskMetaFp = fileStatFingerprint(path.join(taskDir, 'task_metadata.json'))
          const entryFp = taskHistoryEntryFingerprint(taskHistory.byTaskId.get(taskId))
          return `${taskMetaFp}|${entryFp}`
        },
        parseFile: async ({ src, filePath, stat }) => {
          const taskHistory = getTaskHistory(src.path)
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
          return {
            records: parsed.records,
            sessionIds: parsed.records.length > 0 ? [parsed.taskId] : [],
            warnings: parsed.warnings
          }
        }
      })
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
