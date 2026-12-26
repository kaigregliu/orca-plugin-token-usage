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
  parseFirstTimestampMs,
  scanSingleFileSources,
  toNonNegInt,
  walkFiles
} from './index.ts'

function isGeminiSessionJsonName(name: string): boolean {
  return name.startsWith('session-') && name.endsWith('.json')
}

function discoverGeminiSessionFiles(rootPath: string): string[] {
  const isChatsRoot = path.basename(rootPath).toLowerCase() === 'chats'
  return walkFiles(
    rootPath,
    (name, fullPath) => {
      if (fullPath === rootPath) return name.toLowerCase().endsWith('.json')
      if (!isGeminiSessionJsonName(name)) return false
      const parentDir = path.dirname(fullPath)
      return path.basename(parentDir).toLowerCase() === 'chats' || parentDir === rootPath
    },
    isChatsRoot ? { maxDepth: 0 } : undefined
  )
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
  const sessionFallbackTs = parseFirstTimestampMs(
    [data.lastUpdated, data.startTime],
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
    const counts = {
      inputTokens: Math.max(0, rawInput - cacheReadTokens) + toNonNegInt(tokens.tool),
      cacheReadTokens,
      cacheWriteTokens: 0,
      outputTokens: rawOutput,
      reasoningTokens: toNonNegInt(tokens.thoughts)
    }
    if (!hasAnyTokens(counts)) continue

    const model = nonEmptyString(msg.model) ?? 'gemini-cli-unknown'
    const timestampMs = parseFirstTimestampMs([msg.timestamp], sessionFallbackTs)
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
      ...counts,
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
    return scanSingleFileSources({
      provider: 'gemini',
      ctx,
      discoverFiles: (src) => discoverGeminiSessionFiles(src.path),
      getAuxFingerprint: (_src, filePath) => {
        const projectRootFile = resolveProjectRootPath(filePath)
        return projectRootFile ? fileStatFingerprint(projectRootFile) : '0:0'
      },
      parseFile: async ({ src, filePath, stat }) => {
        const workspacePath = readProjectRootWorkspace(resolveProjectRootPath(filePath))
        const parsed = parseGeminiCliSessionFile({
          filePath,
          origin: src.origin,
          machineId: ctx.machineId,
          platform: ctx.platform,
          env: src.env,
          workspacePath,
          fallbackTimestampMs: stat.mtimeMs
        })
        return {
          records: parsed.records,
          sessionIds: parsed.records.length > 0 ? [parsed.sessionId] : [],
          warnings: parsed.warnings
        }
      }
    })
  }
}
