import http from 'node:http'
import { assert, describe, test } from 'orca/testing'
import { buildPeerUsageResponse } from '../aggregator.ts'
import {
  type CachedPeerSnapshot,
  parseOrcaEnvironmentsJson,
  pullRemotePeers,
  testPeerConnection,
  validateAndSanitizePeerUsageResponse
} from '../peer-client.ts'
import { PeerHttpServer, normalizeBindHost } from '../peer-server.ts'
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
        version: '0.1.0',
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

      // 4. Reject missing / wrong Bearer token with 401
      const unauth = await fetch(`${baseUrl}/v1/meta`)
      assert.equal(unauth.status, 401)
      const badToken = await testPeerConnection({ baseUrl, token: 'wrong-token' })
      assert.equal(badToken.ok, false)
      assert.ok(badToken.error?.includes('401'))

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
    } finally {
      await throwingServer.stop()
    }
  })
})
