import http from 'node:http'
import type os from 'node:os'
import { assert, describe, test } from 'orca/testing'
import { PLUGIN_VERSION, buildDashboardSnapshot, buildPeerUsageResponse } from '../aggregator.ts'
import { assertStrictJson } from '../json.ts'
import {
  type CachedPeerSnapshot,
  DEFAULT_PEER_PULL_TIMEOUT_MS,
  DEFAULT_PEER_TEST_TIMEOUT_MS,
  PEER_TOKEN_MISMATCH_ERROR,
  discoverPairedOrcaPeers,
  filterUnaddedDiscoveredPeers,
  isSafeWindowsBatchPath,
  parseOrcaEnvironmentsJson,
  pullRemotePeers,
  resolveOrcaCliCandidates,
  testPeerConnection,
  validateAndSanitizePeerUsageResponse,
  validatePeerUsageResponseDetailed
} from '../peer-client.ts'
import {
  PeerHttpServer,
  detectSuggestedBindHosts,
  normalizeBindHost
} from '../peer-server.ts'
import { cloneDefaultPricing } from '../pricing.ts'
import { formatProviderLabel, isValidRemoteProviderId } from '../providers.ts'
import type { AggregatedBucket } from '../types.ts'
import { deduplicateRemoteMachineBuckets, validateRemotePeer } from '../worker.ts'

describe('Peer HTTP server & client', () => {
  test('enforces Bearer token auth, refuses non-loopback without token, serves /v1/meta & /v1/usage, and caches offline peers', async () => {
    const sampleBuckets: AggregatedBucket[] = [
      {
        day: '2026-12-24',
        hour: 12,
        provider: 'antigravity',
        model: 'gemini-4-neon',
        origin: 'orca',
        env: 'native',
        isSubagent: false,
        projectName: 'secret-repo',
        workspacePath: '/Users/mac/private/secret-repo',
        branch: 'main',
        granularity: 'turn',
        inputTokens: 5000,
        cacheReadTokens: 20000,
        cacheWriteTokens: 0,
        outputTokens: 1500,
        reasoningTokens: 500,
        turns: 3,
        sessionIds: ['s-mac-1'],
        firstTimestampMs: 1798113600000,
        lastTimestampMs: 1798114000000
      }
    ]

    const server = new PeerHttpServer({
      getMeta: () => ({
        machineId: 'mac-mini-01',
        alias: 'Mac Mini',
        platform: 'darwin',
        version: PLUGIN_VERSION,
        providers: ['antigravity', 'codex'],
        lastScanAt: 1798114000000
      }),
      getUsage: (fromMs, toMs) =>
        buildPeerUsageResponse({
          machineId: 'mac-mini-01',
          alias: 'Mac Mini',
          platform: 'darwin',
          lastScanAt: 1798114000000,
          buckets: sampleBuckets,
          fromMs,
          toMs
        })
    })

    try {
      // 1. Refuse non-loopback binding when token is missing
      const blocked = await server.reconfigure({
        enabled: true,
        host: '0.0.0.0',
        port: 0,
        token: null
      })
      assert.equal(blocked.state, 'blocked_no_token')
      assert.equal(blocked.running, false)

      // 2. Bind on loopback with no token -> returns 503
      const noTokenStatus = await server.reconfigure({
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token: null
      })
      assert.equal(noTokenStatus.state, 'listening')
      const baseUrlNoTok = `http://127.0.0.1:${noTokenStatus.port}`
      const res503 = await fetch(`${baseUrlNoTok}/v1/meta`)
      assert.equal(res503.status, 503)

      // 3. Configure valid Bearer token
      const token = 'test-shared-secret-token-123'
      const liveStatus = await server.reconfigure({
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token
      })
      assert.equal(liveStatus.state, 'listening')
      assert.equal(liveStatus.hasToken, true)
      const baseUrl = `http://127.0.0.1:${liveStatus.port}`

      // 4. Reject missing / wrong Bearer token with 401 and actionable mismatch text
      assert.equal(DEFAULT_PEER_PULL_TIMEOUT_MS, 10_000)
      assert.equal(DEFAULT_PEER_TEST_TIMEOUT_MS, 6_000)
      const unauth = await fetch(`${baseUrl}/v1/meta`)
      assert.equal(unauth.status, 401)
      const badToken = await testPeerConnection({ baseUrl, token: 'wrong-token' })
      assert.equal(badToken.ok, false)
      assert.equal(badToken.error, PEER_TOKEN_MISMATCH_ERROR)
      assert.ok(badToken.error?.includes('401'))
      assert.ok(badToken.error?.includes('Token mismatch'))

      // 5. Valid testConnection succeeds
      const okTest = await testPeerConnection({ baseUrl, token })
      assert.equal(okTest.ok, true)
      assert.equal(okTest.meta?.alias, 'Mac Mini')

      // 6. Reject POST with 405
      const postRes = await fetch(`${baseUrl}/v1/meta`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      })
      assert.equal(postRes.status, 405)

      // 7. Pull remote peer & verify workspacePath is stripped over wire
      const cacheStore = new Map<string, CachedPeerSnapshot>()
      const storage = {
        async getCached(peerId: string) {
          return cacheStore.get(peerId) ?? null
        },
        async setCached(peerId: string, snap: CachedPeerSnapshot) {
          cacheStore.set(peerId, snap)
        }
      }

      const syncOnline = await pullRemotePeers({
        peers: [{ id: 'p-mac', name: 'Mac Mini', baseUrl, enabled: true }],
        token,
        storage
      })
      assert.equal(syncOnline.statuses[0]!.status, 'online')
      assert.equal(syncOnline.snapshots.length, 1)
      assert.equal(syncOnline.snapshots[0]!.buckets[0]!.inputTokens, 5000)
      assert.equal(syncOnline.snapshots[0]!.buckets[0]!.workspacePath, undefined)

      // 8. Stop server and verify offline cache fallback preserves data + lastSyncedAt
      await server.stop()
      const syncOffline = await pullRemotePeers({
        peers: [{ id: 'p-mac', name: 'Mac Mini', baseUrl, enabled: true }],
        token,
        storage,
        timeoutMs: 1000
      })
      assert.equal(syncOffline.statuses[0]!.status, 'offline')
      assert.ok(syncOffline.statuses[0]!.lastSyncedAt !== null)
      assert.equal(syncOffline.snapshots.length, 1)
      assert.equal(syncOffline.snapshots[0]!.buckets[0]!.cacheReadTokens, 20000)
    } finally {
      await server.stop()
    }
  })

  test('parseOrcaEnvironmentsJson extracts paired Orca peer hosts into suggested HTTP URLs', () => {
    const sample = JSON.stringify({
      id: 'local',
      ok: true,
      result: {
        environments: [
          {
            id: 'env-1',
            name: 'mac-mini',
            hostPlatform: 'darwin',
            preferredEndpointId: 'ep-1',
            endpoints: [{ id: 'ep-1', kind: 'websocket', endpoint: 'ws://100.64.0.10:6768' }]
          }
        ]
      }
    })
    const discovered = parseOrcaEnvironmentsJson(sample, 17831)
    assert.equal(discovered.length, 1)
    assert.equal(discovered[0]!.name, 'mac-mini')
    assert.equal(discovered[0]!.hostPlatform, 'darwin')
    assert.equal(discovered[0]!.suggestedBaseUrl, 'http://100.64.0.10:17831')
  })

  test('rejects malformed peer buckets, oversized responses, non-HTTP(S) URLs, and deduplicates duplicate remote machineIds', async () => {
    // 1. Malformed bucket validation (missing sessionIds / NaN / invalid provider)
    assert.equal(
      validateAndSanitizePeerUsageResponse({
        machineId: 'm-bad',
        alias: 'Bad',
        platform: 'linux',
        buckets: [{ day: '2026-12-20', hour: 10, provider: 'codex', origin: 'orca', model: 'gpt-5', inputTokens: 100 }]
      }),
      null
    )
    assert.equal(
      validateAndSanitizePeerUsageResponse({
        machineId: 'm-bad',
        alias: 'Bad',
        platform: 'linux',
        buckets: [
          {
            day: '2026-12-20',
            hour: 10,
            provider: 'codex',
            origin: 'orca',
            model: 'gpt-5',
            sessionIds: ['s1'],
            inputTokens: -5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            turns: 1,
            firstTimestampMs: 1,
            lastTimestampMs: 1
          }
        ]
      }),
      null
    )

    // 2. Non-HTTP(S) URL schemes rejected in validateRemotePeer & pullRemotePeers
    assert.equal(validateRemotePeer({ id: 'x', name: 'Bad', baseUrl: 'file:///etc/passwd', enabled: true }), null)
    const nonHttpSync = await pullRemotePeers({
      peers: [{ id: 'p-bad', name: 'Bad', baseUrl: 'ftp://127.0.0.1:21', enabled: true }],
      token: 'tok',
      storage: { async getCached() { return null }, async setCached() {} }
    })
    assert.equal(nonHttpSync.statuses[0]!.status, 'error')
    assert.ok(nonHttpSync.statuses[0]!.error?.includes('http://'))

    // 3. Oversized HTTP response rejected by maxBytes cap
    const bigServer = http.createServer((_req, res) => {
      const payload = JSON.stringify({ machineId: 'm', alias: 'a', platform: 'linux', padding: 'x'.repeat(2048), buckets: [] })
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
      res.end(payload)
    })
    await new Promise<void>((resolve) => bigServer.listen(0, '127.0.0.1', () => resolve()))
    try {
      const addr = bigServer.address() as { port: number }
      const oversized = await pullRemotePeers({
        peers: [{ id: 'p-big', name: 'Big', baseUrl: `http://127.0.0.1:${addr.port}`, enabled: true }],
        token: 'tok',
        maxBytes: 512,
        storage: { async getCached() { return null }, async setCached() {} }
      })
      assert.equal(oversized.statuses[0]!.status, 'offline')
      assert.ok(oversized.statuses[0]!.error?.includes('maximum size limit'))
    } finally {
      await new Promise<void>((resolve) => bigServer.close(() => resolve()))
    }

    // 4. Duplicate remote machineId deduplication prefers online and newest lastSyncedAt
    const deduped = deduplicateRemoteMachineBuckets({
      localMachine: { machineId: 'local-1', alias: 'Win', platform: 'win32', isLocal: true, status: 'online', lastSyncedAt: 100 },
      localBuckets: [],
      peerStatuses: [
        { id: 'p1', name: 'Mac LAN', baseUrl: 'http://192.168.1.2:17831', enabled: true, status: 'offline', lastSyncedAt: 500 },
        { id: 'p2', name: 'Mac Tailscale', baseUrl: 'http://100.64.0.10:17831', enabled: true, status: 'online', lastSyncedAt: 400 }
      ],
      peerSnapshots: [
        { peerId: 'p1', machineId: 'mac-dup', alias: 'Mac LAN', platform: 'darwin', lastSyncedAt: 500, buckets: [] },
        { peerId: 'p2', machineId: 'mac-dup', alias: 'Mac Tailscale', platform: 'darwin', lastSyncedAt: 400, buckets: [] }
      ]
    })
    assert.equal(deduped.length, 2)
    assert.equal(deduped[1]!.machine.alias, 'Mac Tailscale')
    assert.equal(deduped[1]!.machine.status, 'online')
  })

  test('PeerHttpServer normalizes bracketed IPv6 host and returns 500 when provider throws', async () => {
    assert.equal(normalizeBindHost('[::1]'), '::1')
    const throwingServer = new PeerHttpServer({
      getMeta() {
        throw new Error('meta-failure')
      },
      getUsage() {
        throw new Error('usage-failure')
      }
    })
    try {
      const st = await throwingServer.reconfigure({
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token: 'tok-500'
      })
      assert.equal(st.state, 'listening')
      const rMeta = await fetch(`http://127.0.0.1:${st.port}/v1/meta`, {
        headers: { Authorization: 'Bearer tok-500' }
      })
      assert.equal(rMeta.status, 500)
      const rUsage = await fetch(`http://127.0.0.1:${st.port}/v1/usage`, {
        headers: { Authorization: 'Bearer tok-500' }
      })
      assert.equal(rUsage.status, 500)
      assertStrictJson(st, 'PeerHttpServer.getStatus')
      assert.ok(Array.isArray(st.suggestedHosts))
      assert.ok(st.suggestedHosts.includes('0.0.0.0'))
      assert.ok(st.suggestedHosts.includes('127.0.0.1'))
    } finally {
      await throwingServer.stop()
    }
  })

  test('resolveOrcaCliCandidates resolves Windows and macOS install paths and prioritizes ORCA_CLI_COMMAND and .exe over .cmd', () => {
    const winFiles = new Set([
      'c:\\users\\alice\\appdata\\local\\programs\\orca\\resources\\bin\\orca.exe',
      'c:\\users\\alice\\appdata\\local\\programs\\orca\\resources\\bin\\orca.cmd',
      'c:\\users\\alice\\appdata\\roaming\\npm\\orca.cmd'
    ])
    const winCandidates = resolveOrcaCliCandidates({
      platform: 'win32',
      env: {
        ORCA_CLI_COMMAND:
          'C:\\Users\\Alice\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.cmd',
        PATH: 'C:\\Windows\\System32;C:\\Users\\Alice\\AppData\\Roaming\\npm',
        LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
        APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming'
      },
      execPath: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\orca\\Orca.exe',
      homeDir: 'C:\\Users\\Alice',
      existsSync: (p) => winFiles.has(p.toLowerCase())
    })
    // Sibling .exe is prioritized ahead of .cmd even when ORCA_CLI_COMMAND pointed at .cmd
    assert.equal(
      winCandidates[0],
      'C:\\Users\\Alice\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'
    )
    assert.equal(
      winCandidates[1],
      'C:\\Users\\Alice\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.cmd'
    )
    assert.ok(
      winCandidates.includes('C:\\Users\\Alice\\AppData\\Roaming\\npm\\orca.cmd')
    )

    // Even with an empty PATH and unset ORCA_CLI_COMMAND, Windows LOCALAPPDATA install is discovered
    const winNoPath = resolveOrcaCliCandidates({
      platform: 'win32',
      env: { PATH: '', LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' },
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      homeDir: 'C:\\Users\\Alice',
      existsSync: (p) => winFiles.has(p.toLowerCase())
    })
    assert.equal(
      winNoPath[0],
      'C:\\Users\\Alice\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'
    )

    // macOS resolution checks app bundle, Homebrew, /usr/local/bin, and ~/.local/bin
    const macFiles = new Set([
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      '/opt/homebrew/bin/orca',
      '/Users/alice/.local/bin/orca'
    ])
    const macCandidates = resolveOrcaCliCandidates({
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      execPath: '/Applications/Orca.app/Contents/MacOS/Orca',
      homeDir: '/Users/alice',
      existsSync: (p) => macFiles.has(p)
    })
    assert.equal(
      macCandidates[0],
      '/Applications/Orca.app/Contents/Resources/bin/orca'
    )
    assert.ok(macCandidates.includes('/opt/homebrew/bin/orca'))
    assert.ok(macCandidates.includes('/Users/alice/.local/bin/orca'))

    // Safe Windows batch path validation blocks shell metacharacters
    assert.equal(
      isSafeWindowsBatchPath('C:\\Program Files\\Orca\\resources\\bin\\orca.cmd'),
      true
    )
    assert.equal(
      isSafeWindowsBatchPath('C:\\tmp\\orca.cmd & calc.exe'),
      false
    )
    assert.equal(
      isSafeWindowsBatchPath('C:\\tmp\\orca%PATH%.cmd'),
      false
    )
  })

  test('discoverPairedOrcaPeers falls back across failing candidates and parses paired environments', async () => {
    const tried: string[] = []
    const sampleOut = JSON.stringify({
      id: 'local',
      ok: true,
      result: {
        environments: [
          {
            id: 'env-mac',
            name: 'mac-mini',
            hostPlatform: 'darwin',
            preferredEndpointId: 'ws-1',
            endpoints: [
              { id: 'ws-1', kind: 'websocket', endpoint: 'ws://100.113.22.38:6768' }
            ]
          }
        ]
      }
    })

    const res = await discoverPairedOrcaPeers(17831, {
      candidates: ['/missing/orca', 'C:\\Program Files\\Orca\\resources\\bin\\orca.exe'],
      runCandidate: async (candidate) => {
        tried.push(candidate)
        if (candidate === '/missing/orca') {
          throw new Error('ENOENT')
        }
        return sampleOut
      }
    })
    assert.deepEqual(tried, ['/missing/orca', 'C:\\Program Files\\Orca\\resources\\bin\\orca.exe'])
    assert.equal(res.warning, undefined)
    assert.equal(res.peers.length, 1)
    assert.equal(res.peers[0]!.name, 'mac-mini')
    assert.equal(res.peers[0]!.suggestedBaseUrl, 'http://100.113.22.38:17831')
    assertStrictJson(res, 'discoverPairedOrcaPeers.success')

    const failed = await discoverPairedOrcaPeers(17831, {
      candidates: ['/missing/orca'],
      runCandidate: async () => {
        throw new Error('ENOENT')
      }
    })
    assert.deepEqual(failed.peers, [])
    assert.ok(failed.warning?.includes('orca environment list --json'))
    assertStrictJson(failed, 'discoverPairedOrcaPeers.failure')

    // Backend filterUnaddedDiscoveredPeers matches trailing slashes, case, and hostname:port
    const filtered = filterUnaddedDiscoveredPeers(res.peers, [
      { baseUrl: '  HTTP://100.113.22.38:17831///  ' }
    ])
    assert.equal(filtered.unadded.length, 0)
    assert.equal(filtered.alreadyAddedCount, 1)
    assertStrictJson(filtered, 'filterUnaddedDiscoveredPeers.backend')
  })

  test('detectSuggestedBindHosts prioritizes Tailscale CGNAT, then physical LAN, skips fake-IP/loopback, and appends 0.0.0.0 and 127.0.0.1', () => {
    const mk = (
      address: string,
      opts: { family?: 'IPv4' | 'IPv6'; internal?: boolean } = {}
    ): os.NetworkInterfaceInfo =>
      ({
        address,
        netmask: '255.255.255.0',
        family: opts.family ?? 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: opts.internal ?? false,
        cidr: `${address}/24`
      }) as os.NetworkInterfaceInfo

    const hosts = detectSuggestedBindHosts({
      Loopback: [mk('127.0.0.1', { internal: true }), mk('::1', { family: 'IPv6', internal: true })],
      Meta: [mk('198.18.0.0')],
      'VMware Network Adapter VMnet1': [mk('192.168.71.1')],
      'vEthernet (Default Switch)': [mk('172.30.48.1')],
      WLAN: [mk('192.168.14.15'), mk('fe80::1', { family: 'IPv6' })],
      LinkLocal: [mk('169.254.12.34')],
      Tailscale: [mk('100.103.38.79')],
      Ethernet: [mk('10.0.0.25')]
    })

    assertStrictJson(hosts, 'detectSuggestedBindHosts')
    // Tailscale CGNAT first, then physical LANs (WLAN + Ethernet), then virtual LAN, then 0.0.0.0 and 127.0.0.1
    assert.equal(hosts[0], '100.103.38.79')
    assert.equal(hosts[1], '192.168.14.15')
    assert.equal(hosts[2], '10.0.0.25')
    assert.ok(!hosts.includes('198.18.0.0'))
    assert.ok(!hosts.includes('169.254.12.34'))
    assert.equal(hosts[hosts.length - 2], '0.0.0.0')
    assert.equal(hosts[hosts.length - 1], '127.0.0.1')

    // Empty network interfaces still yield 0.0.0.0 and 127.0.0.1
    assert.deepEqual(detectSuggestedBindHosts({}), ['0.0.0.0', '127.0.0.1'])
  })

  test('accepts forward-compatible unknown remote provider IDs, rejects unsafe keys, surfaces detailed validation errors, and formats fallback labels', async () => {
    // 1. Remote provider ID validation
    assert.equal(isValidRemoteProviderId('codex'), true)
    assert.equal(isValidRemoteProviderId('windsurf'), true)
    assert.equal(isValidRemoteProviderId('future-agent_v2'), true)
    assert.equal(isValidRemoteProviderId('__proto__'), false)
    assert.equal(isValidRemoteProviderId('constructor'), false)
    assert.equal(isValidRemoteProviderId('prototype'), false)
    assert.equal(isValidRemoteProviderId('toString'), false)
    assert.equal(isValidRemoteProviderId('Bad Space'), false)
    assert.equal(isValidRemoteProviderId('UPPERCASE'), false)
    assert.equal(isValidRemoteProviderId('../etc'), false)
    assert.equal(isValidRemoteProviderId('<script>'), false)
    assert.equal(isValidRemoteProviderId(''), false)
    assert.equal(isValidRemoteProviderId('a'.repeat(65)), false)

    // 2. Fallback display labels
    assert.equal(formatProviderLabel('antigravity'), 'Antigravity')
    assert.equal(formatProviderLabel('zcode'), 'GLM / ZCode')
    assert.equal(formatProviderLabel('windsurf'), 'Windsurf')
    assert.equal(formatProviderLabel('future-agent_v2'), 'Future Agent V2')
    assert.equal(formatProviderLabel(''), 'Unknown Provider')

    // 3. Detailed validation accepts unknown safe provider and rejects unsafe/malformed payloads with field-level reason
    const futurePayload = {
      machineId: 'peer-future-1',
      alias: 'Newer Machine',
      platform: 'darwin',
      buckets: [
        {
          day: '2026-12-30',
          hour: 10,
          provider: 'future-agent_v2',
          origin: 'external',
          model: 'future-model-1',
          sessionIds: ['s-fut-1'],
          inputTokens: 4000,
          cacheReadTokens: 6000,
          cacheWriteTokens: 0,
          outputTokens: 1000,
          reasoningTokens: 500,
          turns: 2,
          firstTimestampMs: 1798624800000,
          lastTimestampMs: 1798624900000
        }
      ]
    }
    const okRes = validatePeerUsageResponseDetailed(futurePayload)
    assert.equal(okRes.ok, true)
    if (okRes.ok) {
      assert.equal(okRes.response.buckets[0]!.provider, 'future-agent_v2')
      // Verify dashboard snapshot renders fallback label cleanly with strict JSON
      const snap = buildDashboardSnapshot({
        query: { range: 'all', machineId: 'all', origin: 'all', includeSubagents: true },
        localMachine: {
          machineId: 'local-1',
          alias: 'Local',
          platform: 'win32',
          isLocal: true,
          status: 'online',
          lastSyncedAt: 1798624900000
        },
        machineBuckets: [
          {
            machine: {
              machineId: 'peer-future-1',
              alias: 'Newer Machine',
              platform: 'darwin',
              isLocal: false,
              status: 'online',
              lastSyncedAt: 1798624900000
            },
            buckets: okRes.response.buckets
          }
        ],
        sources: [],
        peerServer: {
          enabled: false,
          running: false,
          host: '127.0.0.1',
          port: 17831,
          hasToken: false,
          state: 'stopped',
          suggestedHosts: ['127.0.0.1']
        },
        peers: [],
        pricing: cloneDefaultPricing(),
        settings: {
          machineAlias: 'Local',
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
        },
        lastScanAt: 1798624900000,
        secretsProtection: 'os-keyring',
        isWindows: true,
        nowMs: 1798624900000
      })
      assertStrictJson(snap, 'dashboardSnapshot.unknownRemoteProvider')
      assert.equal(snap.providers.length, 1)
      assert.equal(snap.providers[0]!.provider, 'future-agent_v2')
      assert.equal(snap.providers[0]!.label, 'Future Agent V2')
      assert.equal(snap.providers[0]!.totalTokens, 11_500)
    }

    // 4. Reject prototype-pollution provider key with explicit field-level reason over HTTP
    const badServer = http.createServer((_req, res) => {
      const payload = JSON.stringify({
        machineId: 'peer-bad',
        alias: 'Bad Peer',
        platform: 'linux',
        buckets: [
          {
            day: '2026-12-30',
            hour: 10,
            provider: 'constructor',
            origin: 'orca',
            model: 'm1',
            sessionIds: ['s1'],
            inputTokens: 100,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            turns: 1,
            firstTimestampMs: 1000,
            lastTimestampMs: 1000
          }
        ]
      })
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
      res.end(payload)
    })
    await new Promise<void>((resolve) => badServer.listen(0, '127.0.0.1', () => resolve()))
    try {
      const addr = badServer.address() as { port: number }
      const syncBad = await pullRemotePeers({
        peers: [{ id: 'p-bad', name: 'Bad Peer', baseUrl: `http://127.0.0.1:${addr.port}`, enabled: true }],
        token: 'tok',
        storage: { async getCached() { return null }, async setCached() {} }
      })
      assert.equal(syncBad.statuses[0]!.status, 'error')
      assert.ok(syncBad.statuses[0]!.error?.includes('Invalid /v1/usage response payload:'))
      assert.ok(syncBad.statuses[0]!.error?.includes('bucket[0].provider'))
      assert.ok(syncBad.statuses[0]!.error?.includes('constructor'))
    } finally {
      await new Promise<void>((resolve) => badServer.close(() => resolve()))
    }
  })

  test('strictly rejects impossible calendar dates, reversed timestamps, and non-boolean isSubagent with indexed field paths (P2-7)', () => {
    const baseBucket = {
      day: '2026-12-30',
      hour: 10,
      provider: 'codex',
      origin: 'orca',
      model: 'gpt-5',
      isSubagent: false,
      sessionIds: ['s1'],
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      reasoningTokens: 0,
      turns: 1,
      firstTimestampMs: 1_798_624_800_000,
      lastTimestampMs: 1_798_624_900_000
    }

    const wrap = (buckets: unknown[], extra: Record<string, unknown> = {}) => ({
      machineId: 'peer-strict',
      alias: 'Strict Peer',
      platform: 'darwin',
      buckets,
      ...extra
    })

    // Valid baseline (and leap-year date) passes
    const validRes = validatePeerUsageResponseDetailed(
      wrap([baseBucket, { ...baseBucket, day: '2024-02-29', isSubagent: true }])
    )
    assert.equal(validRes.ok, true)

    // Impossible date 2026-99-99
    const badDate1 = validatePeerUsageResponseDetailed(
      wrap([baseBucket, { ...baseBucket, day: '2026-99-99' }])
    )
    assert.equal(badDate1.ok, false)
    if (!badDate1.ok) {
      assert.ok(badDate1.error.includes('bucket[1].day'))
      assert.ok(badDate1.error.includes('2026-99-99'))
    }

    // Invalid calendar date 2026-02-30 (and non-leap 2026-02-29)
    for (const badDay of ['2026-02-30', '2026-02-29', '2026-04-31', '2026-00-10']) {
      const res = validatePeerUsageResponseDetailed(wrap([{ ...baseBucket, day: badDay }]))
      assert.equal(res.ok, false, `Expected ${badDay} to be rejected`)
      if (!res.ok) {
        assert.ok(res.error.includes('bucket[0].day'))
      }
    }

    // Reversed timestamps (lastTimestampMs < firstTimestampMs)
    const reversedTs = validatePeerUsageResponseDetailed(
      wrap([{ ...baseBucket, firstTimestampMs: 5000, lastTimestampMs: 4000 }])
    )
    assert.equal(reversedTs.ok, false)
    if (!reversedTs.ok) {
      assert.ok(reversedTs.error.includes('bucket[0].lastTimestampMs'))
      assert.ok(reversedTs.error.includes('firstTimestampMs'))
    }

    // String "false" for isSubagent must NOT be coerced to true; must be rejected
    const strFalse = validatePeerUsageResponseDetailed(
      wrap([{ ...baseBucket, isSubagent: 'false' }])
    )
    assert.equal(strFalse.ok, false)
    if (!strFalse.ok) {
      assert.ok(strFalse.error.includes('bucket[0].isSubagent'))
      assert.ok(strFalse.error.includes('boolean'))
    }

    // Numeric 0 / null for isSubagent also rejected
    const numSub = validatePeerUsageResponseDetailed(wrap([{ ...baseBucket, isSubagent: 0 }]))
    assert.equal(numSub.ok, false)
    if (!numSub.ok) {
      assert.ok(numSub.error.includes('bucket[0].isSubagent'))
    }

    // Reversed top-level range rejected
    const reversedRange = validatePeerUsageResponseDetailed(
      wrap([baseBucket], { range: { from: 9000, to: 1000 } })
    )
    assert.equal(reversedRange.ok, false)
    if (!reversedRange.ok) {
      assert.ok(reversedRange.error.includes('range.to'))
    }
  })
})
