import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { assertStrictJson, toStrictJson } from '../json.ts'
import { encodeProtoBytesField, encodeProtoVarintField } from '../protobuf.ts'
import * as workerMain from '../worker.ts'

function buildSampleAntigravityDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
  const usage = Buffer.concat([
    encodeProtoVarintField(1, 1532),
    encodeProtoVarintField(2, 1200),
    encodeProtoVarintField(3, 400),
    encodeProtoVarintField(5, 3000),
    encodeProtoVarintField(9, 100),
    encodeProtoVarintField(10, 300)
  ])
  const f1 = Buffer.concat([
    encodeProtoBytesField(4, usage),
    encodeProtoBytesField(19, 'gemini-4-neon')
  ])
  const blob = encodeProtoBytesField(1, f1)
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, blob)
  db.close()
}

describe('Strict JSON IPC and storage guarantees', () => {
  test('assertStrictJson rejects undefined properties, BigInt, NaN, Infinity, functions, symbols, and non-plain objects', () => {
    const badInputs: unknown[] = [
      { ok: true, error: undefined },
      { nested: [{ branch: undefined }] },
      { count: 10n },
      { value: Number.NaN },
      { value: Number.POSITIVE_INFINITY },
      { value: Number.NEGATIVE_INFINITY },
      { fn: () => {} },
      { sym: Symbol('x') },
      { createdAt: new Date() },
      { items: new Map() },
      { items: new Set() }
    ]

    for (const bad of badInputs) {
      let threw = false
      try {
        assertStrictJson(bad)
      } catch {
        threw = true
      }
      assert.equal(threw, true, 'Expected assertStrictJson to throw on illegal value')

      // toStrictJson must normalize every illegal input into a strictly valid JSON value
      const cleaned = toStrictJson(bad)
      assertStrictJson(cleaned)
    }

    const sanitized = toStrictJson({
      keep: 'yes',
      drop: undefined,
      big: 42n,
      badNum: Number.NaN,
      arr: [1, undefined, Number.POSITIVE_INFINITY]
    }) as Record<string, unknown>
    assert.equal('drop' in sanitized, false)
    assert.equal(sanitized.big, 42)
    assert.equal(sanitized.badNum, 0)
    assert.deepEqual(sanitized.arr, [1, null, 0])
    assertStrictJson(sanitized)
  })

  test('every worker RPC response, panel post, storage.set, and settings.set emits strictly valid JSON with multi-provider data', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-strict-'))
    const envKeys = [
      'HOME',
      'USERPROFILE',
      'APPDATA',
      'LOCALAPPDATA',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'CODEX_HOME',
      'CLAUDE_CONFIG_DIR',
      'GROK_HOME',
      'OPENCODE_DATA_DIR',
      'ZCODE_HOME',
      'HERMES_HOME',
      'MINIMAX_HOME',
      'MIMOCODE_DATA_DIR',
      'GEMINI_CLI_HOME',
      'DSH_HOME',
      'PI_CODING_AGENT_SESSION_DIR'
    ] as const
    const prevEnv: Record<string, string | undefined> = {}
    for (const k of envKeys) prevEnv[k] = process.env[k]

    const fakeHome = path.join(tmpRoot, 'empty-home')
    fs.mkdirSync(fakeHome, { recursive: true })
    process.env.HOME = fakeHome
    process.env.USERPROFILE = fakeHome
    process.env.APPDATA = path.join(fakeHome, 'AppData', 'Roaming')
    process.env.LOCALAPPDATA = path.join(fakeHome, 'AppData', 'Local')
    process.env.XDG_CONFIG_HOME = path.join(fakeHome, '.config')
    process.env.XDG_DATA_HOME = path.join(fakeHome, '.local', 'share')
    process.env.CODEX_HOME = path.join(fakeHome, '.codex')
    process.env.CLAUDE_CONFIG_DIR = path.join(fakeHome, '.claude')
    delete process.env.GROK_HOME
    delete process.env.OPENCODE_DATA_DIR
    delete process.env.ZCODE_HOME
    delete process.env.HERMES_HOME
    delete process.env.MINIMAX_HOME
    delete process.env.MIMOCODE_DATA_DIR
    delete process.env.GEMINI_CLI_HOME
    delete process.env.DSH_HOME
    delete process.env.PI_CODING_AGENT_SESSION_DIR

    try {
      // Seed real-shape fixtures for all 4 local providers (intentionally omitting optional branch/workspace fields)
      const agDir = path.join(tmpRoot, 'ag')
      fs.mkdirSync(path.join(agDir, 'conversations'), { recursive: true })
      buildSampleAntigravityDb(path.join(agDir, 'conversations', 'conv-strict-1.db'))

      const codexDir = path.join(tmpRoot, 'codex')
      fs.mkdirSync(codexDir, { recursive: true })
      fs.writeFileSync(
        path.join(codexDir, 'rollout-strict.jsonl'),
        JSON.stringify({
          timestamp: '2026-12-25T01:00:00.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 200, total_tokens: 2200 },
              total_token_usage: { input_tokens: 2000, output_tokens: 200, total_tokens: 2200 }
            }
          }
        }),
        'utf8'
      )

      const kimiSessDir = path.join(tmpRoot, 'kimi', 'sessions', 'h1', 'ks1')
      fs.mkdirSync(kimiSessDir, { recursive: true })
      fs.writeFileSync(
        path.join(kimiSessDir, 'wire.jsonl'),
        JSON.stringify({
          timestamp: 1798160000,
          message: {
            type: 'StatusUpdate',
            payload: { message_id: 'km-strict-1', token_usage: { input_other: 400, output: 80, input_cache_read: 600, input_cache_creation: 0 } }
          }
        }),
        'utf8'
      )

      const claudeDir = path.join(tmpRoot, 'claude')
      fs.mkdirSync(claudeDir, { recursive: true })
      fs.writeFileSync(
        path.join(claudeDir, 'cl1.jsonl'),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'cl-strict-1',
          timestamp: '2026-12-25T01:05:00.000Z',
          message: { id: 'msg-strict-1', model: 'claude-sonnet-4', usage: { input_tokens: 300, output_tokens: 90 } }
        }),
        'utf8'
      )

      const customPaths = [
        { id: 'p-ag', provider: 'antigravity', path: agDir, enabled: true },
        { id: 'p-cx', provider: 'codex', path: codexDir, enabled: true },
        { id: 'p-km', provider: 'kimi', path: path.join(tmpRoot, 'kimi', 'sessions'), enabled: true },
        { id: 'p-cl', provider: 'claude', path: claudeDir, enabled: true }
      ]

      const host = mockHost({
        settings: {
          machineAlias: 'Strict Test',
          enableAntigravity: true,
          enableCodex: true,
          enableKimi: true,
          enableClaude: true,
          enableWslScan: false,
          showCostEstimates: false,
          showCostInStatusBar: false,
          refreshIntervalSec: 300,
          customPathsJson: JSON.stringify(customPaths),
          peerServerEnabled: false,
          peerServerHost: '127.0.0.1',
          peerServerPort: 17831,
          remotePeersJson: JSON.stringify([
            { id: 'peer-disabled', name: 'Offline Mac', baseUrl: 'http://100.64.0.10:17831', enabled: false }
          ])
        },
        results: {
          'project.list': { projects: [], truncated: false },
          'workspace.list': { workspaces: [], truncated: false },
          'agent.listSessions': {
            sessions: [
              {
                sessionId: 'muse-strict-1',
                agent: 'muse',
                title: 'Plan',
                workspaceId: null,
                hostId: 'local',
                branch: null,
                createdAt: Date.now() - 5000,
                updatedAt: Date.now(),
                messageCount: 2,
                totalTokens: 1500,
                running: false
              }
            ],
            truncated: false
          }
        }
      })

      const worker = await mountWorker(workerMain, { host })
      try {
        const dash = await worker.request('usage.getDashboard', {})
        assertStrictJson(dash, 'usage.getDashboard')

        const refreshed = await worker.request('usage.refresh', { forceFull: true, query: { range: 'all' } })
        assertStrictJson(refreshed, 'usage.refresh')
        assert.ok(refreshed.kpis.totalTokens >= 7770)

        assertStrictJson(await worker.request('usage.export', { format: 'json', query: { range: 'all' } }), 'usage.export.json')
        assertStrictJson(await worker.request('usage.export', { format: 'csv', query: { range: 'all' } }), 'usage.export.csv')
        assertStrictJson(await worker.request('sources.setEnabled', { provider: 'claude', enabled: true }), 'sources.setEnabled')
        assertStrictJson(await worker.request('sources.setWslEnabled', { enabled: false }), 'sources.setWslEnabled')
        assertStrictJson(await worker.request('sources.saveCustomPaths', { customPaths: customPaths as never }), 'sources.saveCustomPaths')
        assertStrictJson(await worker.request('display.setShowCost', { enabled: true }), 'display.setShowCost.true')
        assertStrictJson(await worker.request('display.setShowCost', { enabled: false }), 'display.setShowCost.false')
        assertStrictJson(await worker.request('pricing.save', { pricing: refreshed.pricing }), 'pricing.save')
        assertStrictJson(await worker.request('pricing.reset'), 'pricing.reset')
        assertStrictJson(await worker.request('peer.updateServer', { enabled: false, host: '127.0.0.1', port: 17831, machineAlias: 'Strict Test' }), 'peer.updateServer')
        assertStrictJson(await worker.request('peer.generateToken'), 'peer.generateToken')
        assertStrictJson(await worker.request('peer.setToken', { token: '' }), 'peer.setToken')
        assertStrictJson(await worker.request('peer.saveRemotes', { peers: [{ id: 'peer-disabled', name: 'Offline Mac', baseUrl: 'http://100.64.0.10:17831', enabled: false }] }), 'peer.saveRemotes')
        assertStrictJson(await worker.request('peer.testConnection', { baseUrl: 'ftp://invalid' }), 'peer.testConnection')
        const discoveredRes = await worker.request('peer.discoverOrca')
        assertStrictJson(discoveredRes, 'peer.discoverOrca')
        assert.equal(typeof discoveredRes.alreadyConfiguredCount, 'number')
        assert.ok(Array.isArray(discoveredRes.peers))

        // Verify commands & posts
        await worker.command('token-usage.openPanel')
        assert.ok(worker.posts.length >= 1)
        for (let i = 0; i < worker.posts.length; i++) {
          assertStrictJson(worker.posts[i]!.payload, `worker.posts[${i}].payload`)
        }

        // Verify EVERY storage.set and settings.set call passed strictly valid JSON (zero undefined keys!)
        const storageWrites = host.callsOf('storage.set') as { key: string; value: unknown }[]
        assert.ok(storageWrites.length >= 2)
        for (let i = 0; i < storageWrites.length; i++) {
          const params = storageWrites[i]!
          assertStrictJson(params.value, `storage.set[${i}](${params.key})`)
          const byteLen = Buffer.byteLength(JSON.stringify(params.value), 'utf8')
          assert.ok(byteLen <= 130_000, `Expected chunk ${params.key} (${byteLen} bytes) to stay bounded`)
        }

        const settingsWrites = host.callsOf('settings.set') as { key: string; value: unknown }[]
        for (let i = 0; i < settingsWrites.length; i++) {
          const params = settingsWrites[i]!
          assertStrictJson(params.value, `settings.set[${i}](${params.key})`)
        }

        // Verify zero storage errors in worker logs and zero host refusals
        const storageErrors = worker.logs.filter((l) => l.includes('[storage]'))
        assert.deepEqual(storageErrors, [])
        assert.deepEqual(worker.refusals, [])
      } finally {
        await worker.deactivate()
      }
    } finally {
      for (const k of envKeys) {
        if (prevEnv[k] === undefined) delete process.env[k]
        else process.env[k] = prevEnv[k]
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('Orca mockHost rejects explicit undefined in storage.set and accepts bounded strict JSON chunks', async () => {
    const probeHost = mockHost({ capabilities: ['storage:own'] })
    const probeWorker = await mountWorker(
      {
        default(orca) {
          orca.panels.handle('probe.writeUndefined', async () => {
            try {
              await orca.storage.set('bad', { ok: true, missing: undefined } as never)
              return { rejected: false }
            } catch (err) {
              return { rejected: true, message: err instanceof Error ? err.message : String(err) }
            }
          })
          orca.panels.handle('probe.writeSized', async (input) => {
            const bytes = (input as { bytes: number }).bytes
            try {
              await orca.storage.set('sized', { pad: 'x'.repeat(bytes) })
              return { ok: true }
            } catch (err) {
              return { ok: false, message: err instanceof Error ? err.message : String(err) }
            }
          })
        }
      },
      { host: probeHost }
    )

    try {
      const undefRes = (await probeWorker.request('probe.writeUndefined')) as { rejected: boolean; message?: string }
      assert.equal(undefRes.rejected, true)

      // Confirm 120KB strict JSON chunk is accepted cleanly by Orca's storage.set validator
      const sizedRes = (await probeWorker.request('probe.writeSized', { bytes: 118_000 })) as { ok: boolean; message?: string }
      assert.equal(sizedRes.ok, true, `Expected 118KB chunk to pass storage.set, got: ${sizedRes.message ?? ''}`)
    } finally {
      await probeWorker.deactivate()
    }
  })
})
