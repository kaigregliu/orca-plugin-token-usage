import type { OrcaWorkerApi } from 'orca/worker'
import { normalizePathKey } from '../paths.ts'
import type {
  AggregatedBucket,
  LocalProviderId,
  SourceStatus,
  UsageRecord
} from '../types.ts'
import { recordsToCompactBuckets } from './index.ts'

export interface OrcaWorkspaceInfo {
  id: string
  name: string
  projectName: string
  path: string
  branch: string | null
  hostId: string | null
}

export interface OrcaSessionInfo {
  sessionId: string
  agent: string
  workspaceId: string | null
  hostId: string
  branch: string | null
  createdAt: number | null
  updatedAt: number
  messageCount: number
  totalTokens: number
  running: boolean
}

export interface OrcaEnrichmentData {
  workspacesById: Map<string, OrcaWorkspaceInfo>
  workspacesByPath: Map<string, OrcaWorkspaceInfo>
  sessionsById: Map<string, OrcaSessionInfo>
  sessions: OrcaSessionInfo[]
  warnings: string[]
}

const AGENT_TO_LOCAL_PROVIDER: Record<string, LocalProviderId> = {
  antigravity: 'antigravity',
  codex: 'codex',
  kimi: 'kimi',
  claude: 'claude'
}

export async function fetchOrcaEnrichment(
  orca: Pick<OrcaWorkerApi, 'host'>,
  platform: NodeJS.Platform = process.platform
): Promise<OrcaEnrichmentData> {
  const workspacesById = new Map<string, OrcaWorkspaceInfo>()
  const workspacesByPath = new Map<string, OrcaWorkspaceInfo>()
  const sessionsById = new Map<string, OrcaSessionInfo>()
  const sessions: OrcaSessionInfo[] = []
  const warnings: string[] = []

  const projectNames = new Map<string, string>()

  if (orca.host.has('project.list')) {
    try {
      const res = await orca.host.call('project.list', {})
      for (const p of res.projects ?? []) {
        projectNames.set(p.id, p.name)
      }
    } catch (err) {
      warnings.push(
        `Orca project.list unavailable: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  if (orca.host.has('workspace.list')) {
    try {
      const res = await orca.host.call('workspace.list', {})
      for (const ws of res.workspaces ?? []) {
        const projectName =
          (ws.projectId && projectNames.get(ws.projectId)) ||
          ws.project ||
          ws.name
        const info: OrcaWorkspaceInfo = {
          id: ws.id,
          name: ws.name,
          projectName,
          path: ws.path,
          branch: ws.branch ?? null,
          hostId: ws.hostId ?? null
        }
        workspacesById.set(ws.id, info)
        if (ws.path) {
          workspacesByPath.set(normalizePathKey(ws.path, platform), info)
        }
      }
    } catch (err) {
      warnings.push(
        `Orca workspace.list unavailable: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  if (orca.host.has('agent.listSessions')) {
    try {
      const res = await orca.host.call('agent.listSessions', { limit: 200 })
      for (const s of res.sessions ?? []) {
        const info: OrcaSessionInfo = {
          sessionId: s.sessionId,
          agent: s.agent,
          workspaceId: s.workspaceId ?? null,
          hostId: s.hostId,
          branch: s.branch ?? null,
          createdAt: s.createdAt ?? null,
          updatedAt: s.updatedAt,
          messageCount: s.messageCount,
          totalTokens: s.totalTokens,
          running: s.running
        }
        sessions.push(info)
        sessionsById.set(s.sessionId, info)
      }
    } catch (err) {
      warnings.push(
        `Orca agent.listSessions unavailable: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  return {
    workspacesById,
    workspacesByPath,
    sessionsById,
    sessions,
    warnings
  }
}

export function matchWorkspaceByPath(
  workspacePath: string | undefined,
  enrichment: OrcaEnrichmentData,
  platform: NodeJS.Platform = process.platform
): OrcaWorkspaceInfo | undefined {
  if (!workspacePath) return undefined
  const norm = normalizePathKey(workspacePath, platform)
  const exact = enrichment.workspacesByPath.get(norm)
  if (exact) return exact

  let best: OrcaWorkspaceInfo | undefined
  let bestLen = 0
  for (const [wsNorm, info] of enrichment.workspacesByPath.entries()) {
    const sep = platform === 'win32' ? '\\' : '/'
    if (norm.startsWith(wsNorm + sep) && wsNorm.length > bestLen) {
      best = info
      bestLen = wsNorm.length
    }
  }
  return best
}

export function enrichBucketsWithOrca(
  buckets: AggregatedBucket[],
  enrichment: OrcaEnrichmentData,
  platform: NodeJS.Platform = process.platform
): AggregatedBucket[] {
  return buckets.map((b) => {
    let origin = b.origin
    let projectName = b.projectName
    let branch = b.branch
    let workspacePath = b.workspacePath

    // Buckets arriving from adapters are split per-session (sessionIds.length === 1).
    // Only mark a bucket as origin='orca' when every session in the bucket matches Orca,
    // preventing an external CLI session sharing the same hour/project/model from being flipped.
    if (b.sessionIds.length > 0) {
      const matchedOrcaSessions = b.sessionIds
        .map((sid) => enrichment.sessionsById.get(sid))
        .filter((s): s is OrcaSessionInfo => s !== undefined)

      if (matchedOrcaSessions.length === b.sessionIds.length) {
        origin = 'orca'
        const first = matchedOrcaSessions[0]!
        if (!branch && first.branch) branch = first.branch
        if (first.workspaceId) {
          const ws = enrichment.workspacesById.get(first.workspaceId)
          if (ws) {
            projectName = ws.projectName
            if (!branch && ws.branch) branch = ws.branch
            if (!workspacePath && ws.path) workspacePath = ws.path
          }
        }
      }
    }

    // Enrich projectName / branch by matching workspacePath against Orca workspaces
    const wsByPath = matchWorkspaceByPath(workspacePath, enrichment, platform)
    if (wsByPath) {
      projectName = wsByPath.projectName
      if (!branch && wsByPath.branch) branch = wsByPath.branch
    }

    const { branch: _prevBranch, workspacePath: _prevWs, ...rest } = b
    return {
      ...rest,
      origin,
      projectName,
      ...(branch ? { branch } : {}),
      ...(workspacePath ? { workspacePath } : {})
    }
  })
}

export function buildOrcaFallbackBuckets(options: {
  enrichment: OrcaEnrichmentData
  coveredSessionIds: Set<string>
  enabledLocalProviders?: Set<LocalProviderId>
  machineId: string
  platform: string
}): { buckets: AggregatedBucket[]; sourceStatus: SourceStatus } {
  const records: UsageRecord[] = []
  let fallbackSessionCount = 0

  for (const s of options.enrichment.sessions) {
    if (!Number.isFinite(s.totalTokens) || s.totalTokens <= 0) continue

    // Skip if already parsed by a dedicated local adapter
    if (options.coveredSessionIds.has(s.sessionId)) continue

    // Unconditionally skip agents that have dedicated local adapters (antigravity, codex, kimi, claude)
    // so disabling a local provider in Settings/UI does not get re-injected via Orca fallback.
    if (Object.prototype.hasOwnProperty.call(AGENT_TO_LOCAL_PROVIDER, s.agent.toLowerCase())) {
      continue
    }

    const ws = s.workspaceId
      ? options.enrichment.workspacesById.get(s.workspaceId)
      : undefined

    fallbackSessionCount++
    records.push({
      provider: 'orca',
      origin: 'orca',
      machineId: options.machineId,
      platform: options.platform,
      env: s.hostId && s.hostId !== 'local' ? s.hostId : 'native',
      sessionId: s.sessionId,
      workspacePath: ws?.path,
      projectName: ws?.projectName || 'Orca Session',
      branch: s.branch || ws?.branch || undefined,
      model: `${s.agent} (Orca summary)`,
      timestampMs: s.updatedAt || s.createdAt || Date.now(),
      inputTokens: Math.floor(s.totalTokens),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      granularity: 'summary',
      dedupKey: `orca-summary:${s.agent}:${s.sessionId}`
    })
  }

  return {
    buckets: recordsToCompactBuckets(records, { splitBySession: true }),
    sourceStatus: {
      provider: 'orca',
      label: 'Orca Session History (Fallback)',
      enabled: true,
      discoveredPaths: [
        {
          id: 'orca:host-api',
          path: 'orca://agent.listSessions',
          label: 'Orca Host API (Summary Granularity)',
          env: 'native',
          origin: 'orca',
          exists: true,
          custom: false,
          fileCount: options.enrichment.sessions.length
        }
      ],
      fileCount: options.enrichment.sessions.length,
      sessionCount: fallbackSessionCount,
      lastScanAt: Date.now(),
      warnings: options.enrichment.warnings
    }
  }
}
