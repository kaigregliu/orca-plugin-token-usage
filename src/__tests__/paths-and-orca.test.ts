import { assert, describe, test } from 'orca/testing'
import {
  type OrcaEnrichmentData,
  buildOrcaFallbackBuckets,
  enrichBucketsWithOrca
} from '../adapters/orca-fallback.ts'
import { buildDashboardSnapshot, buildExportData } from '../aggregator.ts'
import { discoverLocalPaths, expandLeadingTilde } from '../paths.ts'
import { cloneDefaultPricing, resolveModelPricing } from '../pricing.ts'
import type { AggregatedBucket, PluginSettingsState } from '../types.ts'

describe('Cross-platform path discovery & Orca enrichment/fallback', () => {
  test('discovers Windows, WSL (wsl.localhost & wsl$), env overrides, and custom paths', () => {
    const existing = new Set([
      'C:\\Users\\alice\\AppData\\Roaming\\orca\\agy-sessions',
      'C:\\Users\\alice\\AppData\\Roaming\\orca\\agy-sessions\\abc12345',
      'C:\\Users\\alice\\AppData\\Roaming\\orca\\agy-sessions\\abc12345\\conversations',
      'C:\\Users\\alice\\.gemini\\antigravity',
      'D:\\custom-codex\\sessions',
      '\\\\wsl.localhost\\Ubuntu',
      '\\\\wsl.localhost\\Ubuntu\\home',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.codex\\sessions',
      '\\\\wsl$\\Debian',
      '\\\\wsl$\\Debian\\home',
      '\\\\wsl$\\Debian\\home\\bob',
      '\\\\wsl$\\Debian\\home\\bob\\.claude\\projects',
      'E:\\archive\\kimi'
    ])
    const dirs: Record<string, string[]> = {
      'C:\\Users\\alice\\AppData\\Roaming\\orca\\agy-sessions': ['abc12345'],
      '\\\\wsl.localhost\\Ubuntu\\home': ['alice'],
      '\\\\wsl$\\Debian\\home': ['bob']
    }

    const found = discoverLocalPaths({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: {
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
        CODEX_HOME: 'D:\\custom-codex',
        CLAUDE_CONFIG_DIR: 'D:\\custom-claude'
      },
      enableWsl: true,
      customPaths: [
        { id: 'c1', provider: 'kimi', path: 'E:\\archive\\kimi', label: 'Archive Kimi', enabled: true }
      ],
      existsSync: (p) => existing.has(p),
      isDirectory: (p) => existing.has(p),
      readdirSync: (p) => dirs[p] ?? [],
      listWslDistros: () => ['Ubuntu', 'Debian']
    })

    assert.ok(
      found.some(
        (d) =>
          d.provider === 'antigravity' &&
          d.origin === 'orca' &&
          d.path.endsWith('abc12345')
      )
    )
    assert.ok(
      found.some((d) => d.provider === 'codex' && d.path === 'D:\\custom-codex\\sessions')
    )
    assert.ok(
      found.some((d) => d.provider === 'claude' && d.path === 'D:\\custom-claude\\projects')
    )
    assert.ok(
      found.some((d) => d.provider === 'codex' && d.env === 'wsl:Ubuntu')
    )
    assert.ok(
      found.some((d) => d.provider === 'claude' && d.env === 'wsl:Debian')
    )
    assert.ok(
      found.some((d) => d.provider === 'kimi' && d.custom && d.path === 'E:\\archive\\kimi')
    )
  })

  test('discovers macOS standard paths cleanly', () => {
    const existing = new Set([
      '/Users/kai/Library/Application Support/orca/agy-sessions',
      '/Users/kai/Library/Application Support/orca/agy-sessions/deadbeef',
      '/Users/kai/Library/Application Support/orca/agy-sessions/deadbeef/conversations',
      '/Users/kai/.codex/sessions',
      '/Users/kai/.kimi/sessions',
      '/Users/kai/.claude/projects'
    ])

    const found = discoverLocalPaths({
      platform: 'darwin',
      homeDir: '/Users/kai',
      env: {},
      enableWsl: false,
      existsSync: (p) => existing.has(p),
      isDirectory: (p) => existing.has(p),
      readdirSync: (p) =>
        p.endsWith('agy-sessions') ? ['deadbeef'] : []
    })

    assert.ok(
      found.some(
        (d) =>
          d.provider === 'antigravity' &&
          d.origin === 'orca' &&
          d.path === '/Users/kai/Library/Application Support/orca/agy-sessions/deadbeef'
      )
    )
    assert.ok(found.some((d) => d.provider === 'codex' && d.path === '/Users/kai/.codex/sessions'))
    assert.ok(found.some((d) => d.provider === 'kimi' && d.path === '/Users/kai/.kimi/sessions'))
    assert.ok(found.some((d) => d.provider === 'claude' && d.path === '/Users/kai/.claude/projects'))
  })

  test('discovers custom ORCA_USER_DATA_PATH profile agy-sessions without duplicating default root', () => {
    const existing = new Set([
      'D:\\orca-profiles\\canary\\agy-sessions',
      'D:\\orca-profiles\\canary\\agy-sessions\\prof1111',
      'D:\\orca-profiles\\canary\\agy-sessions\\prof1111\\conversations',
      'C:\\Users\\alice\\AppData\\Roaming\\orca\\agy-sessions',
      'C:\\Users\\alice\\AppData\\Roaming\\orca\\agy-sessions\\def22222',
      'C:\\Users\\alice\\AppData\\Roaming\\orca\\agy-sessions\\def22222\\conversations'
    ])
    const dirs: Record<string, string[]> = {
      'D:\\orca-profiles\\canary\\agy-sessions': ['prof1111'],
      'C:\\Users\\alice\\AppData\\Roaming\\orca\\agy-sessions': ['def22222']
    }

    const found = discoverLocalPaths({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: {
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
        ORCA_USER_DATA_PATH: 'D:\\orca-profiles\\canary'
      },
      enableWsl: false,
      existsSync: (p) => existing.has(p),
      isDirectory: (p) => existing.has(p),
      readdirSync: (p) => dirs[p] ?? []
    })

    const orcaAgy = found.filter((d) => d.provider === 'antigravity' && d.origin === 'orca')
    assert.equal(orcaAgy.length, 2)
    assert.equal(orcaAgy[0]!.path, 'D:\\orca-profiles\\canary\\agy-sessions\\prof1111')
    assert.equal(orcaAgy[1]!.path, 'C:\\Users\\alice\\AppData\\Roaming\\orca\\agy-sessions\\def22222')

    // When ORCA_USER_DATA_PATH equals the default profile dir, it must not emit duplicate roots
    const deduped = discoverLocalPaths({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: {
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
        ORCA_USER_DATA_PATH: 'C:\\Users\\alice\\AppData\\Roaming\\orca'
      },
      enableWsl: false,
      existsSync: (p) => existing.has(p),
      isDirectory: (p) => existing.has(p),
      readdirSync: (p) => dirs[p] ?? []
    })
    const dedupedOrcaAgy = deduped.filter((d) => d.provider === 'antigravity' && d.origin === 'orca')
    assert.equal(dedupedOrcaAgy.length, 1)
    assert.equal(dedupedOrcaAgy[0]!.path, 'C:\\Users\\alice\\AppData\\Roaming\\orca\\agy-sessions\\def22222')
  })

  test('enriches local buckets with Orca project/branch/origin and adds non-overlapping fallback summary records', () => {
    const enrichment: OrcaEnrichmentData = {
      workspacesById: new Map([
        [
          'ws-1',
          {
            id: 'ws-1',
            name: 'wobbegong',
            projectName: 'orca-plugin-token-usage',
            path: '/repos/orca-plugin-token-usage',
            branch: 'feat/v1',
            hostId: 'local'
          }
        ]
      ]),
      workspacesByPath: new Map([
        [
          '/repos/orca-plugin-token-usage',
          {
            id: 'ws-1',
            name: 'wobbegong',
            projectName: 'orca-plugin-token-usage',
            path: '/repos/orca-plugin-token-usage',
            branch: 'feat/v1',
            hostId: 'local'
          }
        ]
      ]),
      sessionsById: new Map([
        [
          'codex-1',
          {
            sessionId: 'codex-1',
            agent: 'codex',
            workspaceId: 'ws-1',
            hostId: 'local',
            branch: 'feat/v1',
            createdAt: 1797760000000,
            updatedAt: 1797760800000,
            messageCount: 10,
            totalTokens: 50000,
            running: false
          }
        ],
        [
          'muse-1',
          {
            sessionId: 'muse-1',
            agent: 'muse',
            workspaceId: 'ws-1',
            hostId: 'local',
            branch: 'feat/v1',
            createdAt: 1797760000000,
            updatedAt: 1797760900000,
            messageCount: 6,
            totalTokens: 12000,
            running: false
          }
        ]
      ]),
      sessions: [
        {
          sessionId: 'codex-1',
          agent: 'codex',
          workspaceId: 'ws-1',
          hostId: 'local',
          branch: 'feat/v1',
          createdAt: 1797760000000,
          updatedAt: 1797760800000,
          messageCount: 10,
          totalTokens: 50000,
          running: false
        },
        {
          sessionId: 'muse-1',
          agent: 'muse',
          workspaceId: 'ws-1',
          hostId: 'local',
          branch: 'feat/v1',
          createdAt: 1797760000000,
          updatedAt: 1797760900000,
          messageCount: 6,
          totalTokens: 12000,
          running: false
        }
      ],
      warnings: []
    }

    const localBuckets: AggregatedBucket[] = [
      {
        day: '2026-12-20',
        hour: 10,
        provider: 'codex',
        model: 'gpt-6.3-astra',
        origin: 'external',
        env: 'native',
        isSubagent: false,
        projectName: 'orca-plugin-token-usage',
        workspacePath: '/repos/orca-plugin-token-usage',
        granularity: 'turn',
        inputTokens: 10000,
        cacheReadTokens: 30000,
        cacheWriteTokens: 0,
        outputTokens: 8000,
        reasoningTokens: 2000,
        turns: 5,
        sessionIds: ['codex-1'],
        firstTimestampMs: 1797760000000,
        lastTimestampMs: 1797760800000
      }
    ]

    const enriched = enrichBucketsWithOrca(localBuckets, enrichment, 'darwin')
    assert.equal(enriched[0]!.origin, 'orca')
    assert.equal(enriched[0]!.projectName, 'orca-plugin-token-usage')
    assert.equal(enriched[0]!.branch, 'feat/v1')

    const fallback = buildOrcaFallbackBuckets({
      enrichment,
      coveredSessionIds: new Set(['codex-1']),
      enabledLocalProviders: new Set(['antigravity', 'codex', 'kimi', 'claude']),
      machineId: 'm1',
      platform: 'darwin'
    })

    // Only muse-1 should appear as fallback; codex-1 must not be double counted
    assert.equal(fallback.buckets.length, 1)
    assert.equal(fallback.buckets[0]!.provider, 'orca')
    assert.equal(fallback.buckets[0]!.granularity, 'summary')
    assert.equal(fallback.buckets[0]!.inputTokens, 12000)

    // Verify dashboard cacheHitRate excludes summary-only tokens from denominator
    const settings: PluginSettingsState = {
      machineAlias: 'Mac',
      enableAntigravity: true,
      enableCodex: true,
      enableKimi: true,
      enableClaude: true,
      disabledProviders: [],
      enableWslScan: false,
      showCostEstimates: false,
      showCostInStatusBar: false,
      refreshIntervalSec: 120,
      customPaths: [],
      peerServerEnabled: false,
      peerServerHost: '127.0.0.1',
      peerServerPort: 17831,
      remotePeers: []
    }
    const snap = buildDashboardSnapshot({
      query: { range: 'all', machineId: 'all', origin: 'all', includeSubagents: true },
      localMachine: {
        machineId: 'm1',
        alias: 'Mac',
        platform: 'darwin',
        isLocal: true,
        status: 'online',
        lastSyncedAt: 1797760900000
      },
      machineBuckets: [
        {
          machine: {
            machineId: 'm1',
            alias: 'Mac',
            platform: 'darwin',
            isLocal: true,
            status: 'online',
            lastSyncedAt: 1797760900000
          },
          buckets: [...enriched, ...fallback.buckets]
        }
      ],
      sources: [fallback.sourceStatus],
      peerServer: {
        enabled: false,
        running: false,
        host: '127.0.0.1',
        port: 17831,
        hasToken: false,
        state: 'stopped'
      },
      peers: [],
      pricing: cloneDefaultPricing(),
      settings,
      lastScanAt: 1797760900000,
      secretsProtection: 'os-keyring',
      isWindows: false,
      nowMs: 1797760900000
    })

    assert.equal(snap.kpis.totalTokens, 62000)
    assert.equal(snap.kpis.summaryOnlyTokens, 12000)
    // Cache hit rate = 30000 / (10000 + 30000) = 0.75 (not diluted by 12000 summary tokens)
    assert.equal(snap.kpis.cacheHitRate, 0.75)

    const csv = buildExportData(snap, 'csv')
    assert.ok(csv.content.includes('gpt-6.3-astra'))
    assert.ok(csv.content.includes('muse (Orca summary)'))
  })

  test('Orca fallback never re-injects disabled local providers and enrichBucketsWithOrca never flips external sessions', () => {
    const enrichment: OrcaEnrichmentData = {
      workspacesById: new Map(),
      workspacesByPath: new Map(),
      sessionsById: new Map([
        [
          'codex-orca-sess',
          {
            sessionId: 'codex-orca-sess',
            agent: 'codex',
            workspaceId: null,
            hostId: 'local',
            branch: null,
            createdAt: 1797760000000,
            updatedAt: 1797760800000,
            messageCount: 3,
            totalTokens: 9000,
            running: false
          }
        ],
        [
          'claude-disabled-sess',
          {
            sessionId: 'claude-disabled-sess',
            agent: 'claude',
            workspaceId: null,
            hostId: 'local',
            branch: null,
            createdAt: 1797760000000,
            updatedAt: 1797760800000,
            messageCount: 2,
            totalTokens: 7000,
            running: false
          }
        ],
        [
          'muse-sess',
          {
            sessionId: 'muse-sess',
            agent: 'muse',
            workspaceId: null,
            hostId: 'local',
            branch: null,
            createdAt: 1797760000000,
            updatedAt: 1797760800000,
            messageCount: 2,
            totalTokens: 4000,
            running: false
          }
        ]
      ]),
      sessions: [
        {
          sessionId: 'codex-orca-sess',
          agent: 'codex',
          workspaceId: null,
          hostId: 'local',
          branch: null,
          createdAt: 1797760000000,
          updatedAt: 1797760800000,
          messageCount: 3,
          totalTokens: 9000,
          running: false
        },
        {
          sessionId: 'claude-disabled-sess',
          agent: 'claude',
          workspaceId: null,
          hostId: 'local',
          branch: null,
          createdAt: 1797760000000,
          updatedAt: 1797760800000,
          messageCount: 2,
          totalTokens: 7000,
          running: false
        },
        {
          sessionId: 'muse-sess',
          agent: 'muse',
          workspaceId: null,
          hostId: 'local',
          branch: null,
          createdAt: 1797760000000,
          updatedAt: 1797760800000,
          messageCount: 2,
          totalTokens: 4000,
          running: false
        }
      ],
      warnings: []
    }

    // Even when ALL dedicated local providers are disabled, codex and claude MUST NOT appear in Orca fallback
    const fallback = buildOrcaFallbackBuckets({
      enrichment,
      coveredSessionIds: new Set(),
      enabledLocalProviders: new Set(),
      machineId: 'm1',
      platform: 'darwin'
    })
    assert.equal(fallback.buckets.length, 1)
    assert.equal(fallback.buckets[0]!.model, 'muse (Orca summary)')

    // Separate per-session buckets in same hour/project/model: Orca session flips to 'orca', external stays 'external'
    const baseBucket = {
      day: '2026-12-20',
      hour: 10,
      provider: 'codex' as const,
      model: 'gpt-6.3-astra',
      origin: 'external' as const,
      env: 'native',
      isSubagent: false,
      projectName: 'demo',
      granularity: 'turn' as const,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100,
      reasoningTokens: 0,
      turns: 1,
      firstTimestampMs: 1797760000000,
      lastTimestampMs: 1797760800000
    }
    const enriched = enrichBucketsWithOrca(
      [
        { ...baseBucket, sessionIds: ['codex-orca-sess'] },
        { ...baseBucket, sessionIds: ['codex-external-cli-sess'] },
        { ...baseBucket, sessionIds: ['codex-orca-sess', 'codex-external-cli-sess'] }
      ],
      enrichment,
      'darwin'
    )
    assert.equal(enriched[0]!.origin, 'orca')
    assert.equal(enriched[1]!.origin, 'external')
    assert.equal(enriched[2]!.origin, 'external')
  })

  test('expands leading ~/ and ~\\ in env vars and custom paths, and enforces pricing token boundaries', () => {
    assert.equal(expandLeadingTilde('~/custom/codex', '/Users/kai', 'darwin'), '/Users/kai/custom/codex')
    assert.equal(expandLeadingTilde('~\\custom\\claude', 'C:\\Users\\alice', 'win32'), 'C:\\Users\\alice\\custom\\claude')

    const discovered = discoverLocalPaths({
      platform: 'darwin',
      homeDir: '/Users/kai',
      env: { CODEX_HOME: '~/alt-codex', CLAUDE_CONFIG_DIR: '~/alt-claude' },
      enableWsl: false,
      customPaths: [{ id: 'c1', provider: 'kimi', path: '~/alt-kimi/sessions', enabled: true }],
      existsSync: () => true,
      isDirectory: () => false,
      readdirSync: () => []
    })
    assert.ok(discovered.some((d) => d.provider === 'codex' && d.path === '/Users/kai/alt-codex/sessions'))
    assert.ok(discovered.some((d) => d.provider === 'claude' && d.path === '/Users/kai/alt-claude/projects'))
    assert.ok(discovered.some((d) => d.provider === 'kimi' && d.path === '/Users/kai/alt-kimi/sessions'))

    // Pricing boundary: "pro3" must NOT match "o3"; "o3-mini" MUST match "o3"; "gemini-4-helium" resolves to helium
    const pricing = cloneDefaultPricing()
    assert.equal(resolveModelPricing('pro3', pricing).inputPer1M, pricing.default!.inputPer1M)
    assert.equal(resolveModelPricing('o3-mini', pricing).inputPer1M, pricing.o3!.inputPer1M)
    assert.equal(resolveModelPricing('gemini-4-helium', pricing).inputPer1M, pricing['gemini-4-helium']!.inputPer1M)
  })
})
