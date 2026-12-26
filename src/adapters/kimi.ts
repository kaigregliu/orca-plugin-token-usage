import crypto from 'node:crypto'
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
  parseTimestampMs,
  scanSingleFileSources,
  streamJsonl,
  toNonNegInt,
  walkFiles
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

function resolveKimiRootDir(filePath: string, sourcePath: string): string {
  const layout = resolveKimiWireLayout(filePath)
  let dir = path.resolve(layout.sessionDir)
  for (let level = 0; level <= 4; level++) {
    if (
      fs.existsSync(path.join(dir, 'kimi.json')) ||
      fs.existsSync(path.join(dir, 'config.toml'))
    ) {
      return dir
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return path.dirname(sourcePath)
}

function loadKimiRootMetadata(kimiRoot: string): KimiRootMetadata {
  const workDirByHash = new Map<string, string>()
  let defaultModel = 'kimi-for-coding'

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

  const { malformedLines } = await streamJsonl(options.filePath, (obj) => {
    // Kimi Code v2: profile.bind provides fallback modelAlias for subsequent usage.record lines
    if (obj.type === 'profile.bind') {
      const alias = nonEmptyString(obj.model) ?? nonEmptyString(obj.modelAlias)
      if (alias) boundModel = alias
      return
    }

    // Kimi Code v2: usage.record (both usageScope "turn" and "session" are additive LLM calls)
    if (obj.type === 'usage.record') {
      const usage = asRecord(obj.usage)
      if (!usage) return

      const counts = {
        inputTokens: toNonNegInt(usage.inputOther ?? usage.input_other),
        cacheReadTokens: toNonNegInt(usage.inputCacheRead ?? usage.input_cache_read),
        cacheWriteTokens: toNonNegInt(
          usage.inputCacheCreation ?? usage.input_cache_creation
        ),
        outputTokens: toNonNegInt(usage.output),
        reasoningTokens: toNonNegInt(usage.reasoning)
      }
      if (!hasAnyTokens(counts)) return

      const agentId = nonEmptyString(obj.agentId) ?? layout.agentIdFromDir
      const isSubagent = Boolean(agentId && agentId !== 'main')
      const recordSessionId = isSubagent ? `${baseSessionId}:${agentId}` : baseSessionId
      const parentSessionId = isSubagent ? baseSessionId : undefined
      const model = nonEmptyString(obj.model) ?? boundModel ?? currentModel
      const timestampMs = parseFirstTimestampMs(
        [obj.time, obj.timestamp],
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
        ...counts,
        granularity: 'turn',
        dedupKey
      })
      return
    }

    // Legacy Kimi CLI v1: StatusUpdate inside message.payload
    const msg = asRecord(obj.message)
    if (!msg) return

    const payload = asRecord(msg.payload)
    if (!payload) return

    const payloadModel = nonEmptyString(payload.model)
    if (payloadModel) {
      currentModel = payloadModel
    }

    if (msg.type !== 'StatusUpdate') return
    const usage = asRecord(payload.token_usage)
    if (!usage) return

    const counts = {
      inputTokens: toNonNegInt(usage.input_other),
      cacheReadTokens: toNonNegInt(usage.input_cache_read),
      cacheWriteTokens: toNonNegInt(usage.input_cache_creation),
      outputTokens: toNonNegInt(usage.output),
      reasoningTokens: toNonNegInt(usage.reasoning)
    }
    if (!hasAnyTokens(counts)) return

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
      ...counts,
      granularity: 'turn',
      dedupKey
    })
  })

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
    const rootMetaCache = new Map<string, KimiRootMetadata>()
    const getRootMeta = (filePath: string, sourcePath: string): KimiRootMetadata => {
      const rootDir = resolveKimiRootDir(filePath, sourcePath)
      let meta = rootMetaCache.get(rootDir)
      if (!meta) {
        meta = loadKimiRootMetadata(rootDir)
        rootMetaCache.set(rootDir, meta)
      }
      return meta
    }

    return scanSingleFileSources({
      provider: 'kimi',
      ctx,
      discoverFiles: (src) => walkFiles(src.path, (name) => name === 'wire.jsonl'),
      getAuxFingerprint: (src, filePath) => {
        const rootMeta = getRootMeta(filePath, src.path)
        const layout = resolveKimiWireLayout(filePath)
        const stateFp = fileStatFingerprint(layout.statePath)
        const resolvedWorkDir = rootMeta.workDirByHash.get(layout.workspaceHashDir) ?? ''
        return `${stateFp}|${resolvedWorkDir}|${rootMeta.defaultModel}`
      },
      parseFile: async ({ src, filePath, stat }) => {
        const rootMeta = getRootMeta(filePath, src.path)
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
        return {
          records: parsed.records,
          sessionIds: parsed.sessionIds,
          warnings: parsed.warnings
        }
      }
    })
  }
}
