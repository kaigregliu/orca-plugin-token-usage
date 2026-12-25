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

function isGeminiSessionJsonName(name: string): boolean {
  return name.startsWith('session-') && name.endsWith('.json')
}

function walkGeminiSessionFiles(rootPath: string): string[] {
  try {
    const st = fs.statSync(rootPath)
    if (st.isFile()) {
      return path.basename(rootPath).endsWith('.json') ? [rootPath] : []
    }
  } catch {
    return []
  }

  const results: string[] = []
  const baseName = path.basename(rootPath).toLowerCase()
  if (baseName === 'chats') {
    try {
      for (const ent of fs.readdirSync(rootPath, { withFileTypes: true })) {
        if (ent.isFile() && isGeminiSessionJsonName(ent.name)) {
          results.push(path.join(rootPath, ent.name))
        }
      }
    } catch {
      return []
    }
    return results
  }

  const stack = [rootPath]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    const dirName = path.basename(dir).toLowerCase()
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        stack.push(full)
      } else if (ent.isFile() && isGeminiSessionJsonName(ent.name)) {
        if (dirName === 'chats' || dir === rootPath) {
          results.push(full)
        }
      }
    }
  }
  return results
}

function resolveProjectRootPath(sessionFilePath: string): string | null {
  const parent = path.dirname(sessionFilePath)
  if (path.basename(parent).toLowerCase() === 'chats') {
    return path.join(path.dirname(parent), '.project_root')
  }
  return path.join(parent, '.project_root')
}

function readProjectRootWorkspace(projectRootFile: string | null): string | undefined {
  if (!projectRootFile || !fs.existsSync(projectRootFile)) return undefined
  try {
    const content = fs.readFileSync(projectRootFile, 'utf8').trim()
    return content || undefined
  } catch {
    return undefined
  }
}

export function parseGeminiCliSessionFile(options: {
  filePath: string
  origin: UsageOrigin
  machineId: string
  platform: string
  env: string
  workspacePath?: string
  fallbackTimestampMs: number
}): { records: UsageRecord[]; sessionId: string; warnings: string[] } {
  const records: UsageRecord[] = []
  const warnings: string[] = []
  const fallbackSessionId = path.basename(options.filePath, '.json')

  let data: Record<string, unknown> | null = null
  try {
    data = asRecord(JSON.parse(fs.readFileSync(options.filePath, 'utf8')))
  } catch (err) {
    warnings.push(
      `Gemini CLI session parse failed (${path.basename(options.filePath)}): ${err instanceof Error ? err.message : String(err)}`
    )
    return { records, sessionId: fallbackSessionId, warnings }
  }
  if (!data) {
    return { records, sessionId: fallbackSessionId, warnings }
  }

  const sessionId = nonEmptyString(data.sessionId) ?? fallbackSessionId
  const sessionFallbackTs = parseTimestampMs(
    data.lastUpdated ?? data.startTime,
    options.fallbackTimestampMs
  )
  const messages = Array.isArray(data.messages) ? data.messages : []
  const projectName = inferProjectNameFromPath(options.workspacePath)

  for (let idx = 0; idx < messages.length; idx++) {
    const msg = asRecord(messages[idx])
    if (!msg) continue
    const tokens = asRecord(msg.tokens)
    if (!tokens) continue

    const rawInput = toNonNegInt(tokens.input)
    const rawOutput = toNonNegInt(tokens.output)
    const typeStr = nonEmptyString(msg.type)?.toLowerCase()
    const roleStr = nonEmptyString(msg.role)?.toLowerCase()
    const isModelTurn =
      typeStr === 'gemini' || roleStr === 'model' || rawOutput > 0 || rawInput > 0
    if (!isModelTurn) continue

    const cacheReadTokens = toNonNegInt(tokens.cached)
    const inputTokens = Math.max(0, rawInput - cacheReadTokens) + toNonNegInt(tokens.tool)
    const outputTokens = rawOutput
    const reasoningTokens = toNonNegInt(tokens.thoughts)
    const cacheWriteTokens = 0

    if (
      inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens + reasoningTokens ===
      0
    ) {
      continue
    }

    const model = nonEmptyString(msg.model) ?? 'gemini-cli-unknown'
    const timestampMs = parseTimestampMs(msg.timestamp, sessionFallbackTs)
    const msgId =
      nonEmptyString(msg.id) ??
      (typeof msg.id === 'number' && Number.isFinite(msg.id) ? String(msg.id) : undefined)

    records.push({
      provider: 'gemini',
      origin: options.origin,
      machineId: options.machineId,
      platform: options.platform,
      env: options.env,
      sessionId,
      workspacePath: options.workspacePath,
      projectName,
      model,
      timestampMs,
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      granularity: 'turn',
      dedupKey: `gemini:${sessionId}:${msgId ?? idx}`
    })
  }

  return { records, sessionId, warnings }
}

export const geminiCliAdapter: UsageAdapter = {
  provider: 'gemini',
  label: PROVIDER_LABELS.gemini,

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
      { filePath: string; src: (typeof ctx.sources)[number] }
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

      const files = walkGeminiSessionFiles(src.path)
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
          candidatesByCanon.set(canon, { filePath, src })
        }
      }
    }

    const fileCount = candidatesByCanon.size

    for (const [canon, { filePath, src }] of candidatesByCanon.entries()) {
      let stat: fs.Stats
      try {
        stat = fs.statSync(filePath)
      } catch {
        continue
      }

      const projectRootFile = resolveProjectRootPath(filePath)
      const auxFingerprint = projectRootFile ? fileStatFingerprint(projectRootFile) : '0:0'

      const cacheKey = `gemini::${canon}`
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

      const workspacePath = readProjectRootWorkspace(projectRootFile)
      const parsed = parseGeminiCliSessionFile({
        filePath,
        origin: src.origin,
        machineId: ctx.machineId,
        platform: ctx.platform,
        env: src.env,
        workspacePath,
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
    }

    return {
      provider: 'gemini',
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
