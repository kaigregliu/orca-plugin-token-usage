import { assert, describe, test } from 'orca/testing'
import { buildPeerUsageResponse } from '../aggregator.ts'
import {
  type CachedPeerSnapshot,
  parseOrcaEnvironmentsJson,
  pullRemotePeers,
  testPeerConnection
} from '../peer-client.ts'
import { PeerHttpServer } from '../peer-server.ts'
import type { AggregatedBucket } from '../types.ts'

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
})
