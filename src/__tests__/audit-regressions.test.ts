import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { assert, describe, test } from 'orca/testing'
import {
  copyTextToClipboard,
  createAsyncQueue,
  createRequestSequencer,
  reconcileSelectedMachine,
  savePeerServerWithOptionalToken
} from '../../panel/panel-helpers.js'
import { claudeAdapter } from '../adapters/claude.ts'
import { clineAdapter } from '../adapters/cline-family.ts'
import { codexAdapter } from '../adapters/codex.ts'
import { dshAdapter } from '../adapters/dsh.ts'
import {
  normalizeInclusiveUsage,
  parseFirstTimestampMs,
  walkFiles
} from '../adapters/index.ts'
import { kimiAdapter } from '../adapters/kimi.ts'
import { minimaxAdapter } from '../adapters/minimax.ts'
import { opencodeAdapter } from '../adapters/opencode-sqlite.ts'
import { enrichBucketsWithOrca } from '../adapters/orca-fallback.ts'
import { decomposeZCodeTokens } from '../adapters/zcode.ts'
import { runLocalScan } from '../aggregator.ts'
import { assertStrictJson, toStrictJson } from '../json.ts'
import { discoverLocalPaths } from '../paths.ts'
import {
  isValidHttpBaseUrl,
  parseOrcaEnvironmentsJson,
  pullRemotePeers,
  resolveOrcaCliCandidates
} from '../peer-client.ts'
import { PeerHttpServer } from '../peer-server.ts'
import { cloneDefaultPricing, resolveModelPricing, sanitizePricingTable } from '../pricing.ts'
import { decodeAntigravityGenMetadata } from '../protobuf.ts'
import { withReadOnlySqlite } from '../sqlite.ts'

function encodeVarint(value: number): Buffer {
  const bytes: number[] = []
  let v = value >>> 0
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  bytes.push(v)
  return Buffer.from(bytes)
}

function encodeFieldVarint(fieldNum: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)])
}

function encodeFieldBytes(fieldNum: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payload.length), payload])
}

function wrapGenMetadata(usagePayload: Buffer): Buffer {
  const inner = encodeFieldBytes(4, usagePayload)
  return encodeFieldBytes(1, inner)
}

describe('Core audit regression pins', () => {
  test('parseOrcaEnvironmentsJson does not double-bracket IPv6 hosts', () => {
    const raw = JSON.stringify({
      result: {
        environments: [
          {
            id: 'env-v6',
            name: 'IPv6 Box',
            hostPlatform: 'linux',
            preferredEndpointId: 'ep-1',
            endpoints: [{ id: 'ep-1', endpoint: 'ws://[fd7a:115c:a1e0::1]:6768' }]
          }
        ]
      }
    })
    const peers = parseOrcaEnvironmentsJson(raw, 17831)
    assert.equal(peers.length, 1)
    assert.equal(peers[0]!.suggestedBaseUrl, 'http://[fd7a:115c:a1e0::1]:17831')
    assert.equal(isValidHttpBaseUrl(peers[0]!.suggestedBaseUrl), true)
  })

  test('resolveOrcaCliCandidates on Linux prefers execPath and orca-ide over GNOME /usr/bin/orca', () => {
    const existing = new Set([
      '/opt/Orca/resources/bin/orca',
      '/usr/bin/orca',
      '/usr/local/bin/orca-ide'
    ])
    const candidates = resolveOrcaCliCandidates({
      platform: 'linux',
      env: { PATH: '/usr/bin:/usr/local/bin' },
      execPath: '/opt/Orca/orca',
      homeDir: '/home/alice',
      existsSync: (p) => existing.has(p)
    })
    assert.equal(candidates[0], '/opt/Orca/resources/bin/orca')
    assert.ok(candidates.includes('/usr/local/bin/orca-ide'))
    assert.ok(!candidates.includes('/usr/bin/orca'))
  })

  test('sanitizePricingTable rejects null/empty/boolean/prototype keys, canonicalizes case, and matches vendor-prefixed qwen', () => {
    const raw = JSON.parse(
      '{"__proto__":{"inputPer1M":999},"toString":{"inputPer1M":5},"Gemini-4-Neon":{"inputPer1M":42},"claude-opus-4":{"inputPer1M":"","cacheReadPer1M":null,"outputPer1M":false}}'
    )
    const table = sanitizePricingTable(raw)
    assertStrictJson(table)
    assert.equal(Object.getPrototypeOf(table), Object.prototype)

    const defaults = cloneDefaultPricing()
    assert.equal(table['claude-opus-4']!.inputPer1M, defaults['claude-opus-4']!.inputPer1M)
    assert.equal(table['claude-opus-4']!.cacheReadPer1M, defaults['claude-opus-4']!.cacheReadPer1M)
    assert.equal(table['claude-opus-4']!.outputPer1M, defaults['claude-opus-4']!.outputPer1M)

    const neon = resolveModelPricing('gemini-4-neon', table)
    assert.equal(neon.inputPer1M, 42)

    const ollamaQwen = resolveModelPricing('ollama/qwen3.8-flash', defaults)
    assert.equal(ollamaQwen.inputPer1M, 0)
    assert.equal(ollamaQwen.outputPer1M, 0)
  })

  test('decodeAntigravityGenMetadata preserves implied reasoning tokens when field 9 is omitted and warns if thinking > totalOutput', () => {
    // Usage field 2 (uncachedInput=100), field 3 (totalOutput=500), field 10 (visibleOutput=100), no field 9 (thinking)
    const impliedBuf = wrapGenMetadata(
      Buffer.concat([
        encodeFieldVarint(2, 100),
        encodeFieldVarint(3, 500),
        encodeFieldVarint(10, 100)
      ])
    )
    const res1 = decodeAntigravityGenMetadata(impliedBuf)
    assert.ok(res1)
    assert.equal(res1!.outputTokens, 100)
    assert.equal(res1!.reasoningTokens, 400)
    assert.equal(res1!.warnings.length, 0)

    // Usage field 2 (uncachedInput=10), field 3 (totalOutput=50), field 9 (thinking=120), no field 10 (visibleOutput)
    const overBuf = wrapGenMetadata(
      Buffer.concat([
        encodeFieldVarint(2, 10),
        encodeFieldVarint(3, 50),
        encodeFieldVarint(9, 120)
      ])
    )
    const res2 = decodeAntigravityGenMetadata(overBuf)
    assert.ok(res2)
    assert.equal(res2!.outputTokens, 0)
    assert.equal(res2!.reasoningTokens, 120)
    assert.ok(res2!.warnings.some((w) => w.includes('thinking(120) > totalOutput(50)')))
  })

  test('toStrictJson produces valid strict JSON for sparse arrays and own __proto__ keys', () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3]
    const cleanArr = toStrictJson(sparse)
    assertStrictJson(cleanArr)
    assert.deepEqual(cleanArr, [1, null, 3])

    const withProto = JSON.parse('{"__proto__":{"a":1},"ok":2}')
    const cleanObj = toStrictJson(withProto)
    assertStrictJson(cleanObj)
    assert.equal(Object.getPrototypeOf(cleanObj), Object.prototype)
  })

  test('discoverLocalPaths expands Linux XDG_CONFIG_HOME tilde, avoids bogus exists:false with ORCA_USER_DATA_PATH, and uses platform basename', () => {
    const existing = new Set(['/custom/orca/agy-sessions'])
    const found = discoverLocalPaths({
      platform: 'linux',
      homeDir: '/home/bob',
      env: {
        ORCA_USER_DATA_PATH: '/custom/orca',
        XDG_CONFIG_HOME: '~/.myconfig'
      },
      enableWsl: false,
      customPaths: [
        { id: 'c1', provider: 'codex', path: '/tmp/foo/my-codex-dir', enabled: true }
      ],
      existsSync: (p) => existing.has(p),
      isDirectory: () => false,
      readdirSync: () => []
    })
    const agOrca = found.filter((d) => d.provider === 'antigravity' && d.origin === 'orca')
    assert.equal(agOrca.length, 1)
    assert.equal(agOrca[0]!.path, '/custom/orca/agy-sessions')
    assert.equal(agOrca[0]!.exists, true)

    const custom = found.find((d) => d.custom)
    assert.ok(custom)
    assert.equal(custom!.label, 'Custom (my-codex-dir)')
  })

  test('enrichBucketsWithOrca preserves exact workspaceId projectName over path-based lookup', () => {
    const wsA = {
      id: 'ws-a',
      name: 'ws-a',
      projectName: 'ExactProject',
      path: '/repos/shared',
      branch: 'feat/exact',
      hostId: 'local'
    }
    const wsB = {
      id: 'ws-b',
      name: 'ws-b',
      projectName: 'OtherProject',
      path: '/repos/shared',
      branch: 'main',
      hostId: 'local'
    }
    const enriched = enrichBucketsWithOrca(
      [
        {
          day: '2026-12-25',
          hour: 8,
          provider: 'codex',
          model: 'gpt-5',
          origin: 'external',
          env: 'native',
          isSubagent: false,
          projectName: 'shared',
          workspacePath: '/repos/shared',
          granularity: 'turn',
          inputTokens: 100,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 50,
          reasoningTokens: 0,
          turns: 1,
          sessionIds: ['sess-1'],
          firstTimestampMs: 1000,
          lastTimestampMs: 1000
        }
      ],
      {
        workspacesById: new Map([
          ['ws-a', wsA],
          ['ws-b', wsB]
        ]),
        workspacesByPath: new Map([['/repos/shared', wsB]]),
        sessionsById: new Map([
          [
            'sess-1',
            {
              sessionId: 'sess-1',
              agent: 'codex',
              workspaceId: 'ws-a',
              hostId: 'local',
              branch: null,
              createdAt: 1000,
              updatedAt: 1000,
              messageCount: 2,
              totalTokens: 150,
              running: false
            }
          ]
        ]),
        sessions: [],
        warnings: []
      },
      'linux'
    )
    assert.equal(enriched[0]!.projectName, 'ExactProject')
    assert.equal(enriched[0]!.origin, 'orca')
  })

  test('withReadOnlySqlite recovers WAL temp copy even when -shm is absent', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-wal-noshm-'))
    const dbPath = path.join(tmpDir, 'test.db')
    try {
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(dbPath)
      db.exec('PRAGMA journal_mode = WAL;')
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT);')
      db.exec("INSERT INTO items (val) VALUES ('from-wal');")
      // Keep db open so -wal has uncheckpointed frames, then copy only db + -wal to a separate dir without -shm
      const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-wal-iso-'))
      const isoDb = path.join(isolatedDir, 'test.db')
      try {
        fs.copyFileSync(dbPath, isoDb)
        if (fs.existsSync(`${dbPath}-wal`)) {
          fs.copyFileSync(`${dbPath}-wal`, `${isoDb}-wal`)
        }
        // Explicitly ensure -shm does not exist alongside isoDb
        assert.equal(fs.existsSync(`${isoDb}-shm`), false)

        const rows = await withReadOnlySqlite(isoDb, (reader) =>
          reader.all<{ val: string }>('SELECT val FROM items')
        )
        assert.equal(rows.length, 1)
        assert.equal(rows[0]!.val, 'from-wal')
      } finally {
        db.close()
        fs.rmSync(isolatedDir, { recursive: true, force: true })
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('PeerHttpServer serializes overlapping reconfigure and stop without leaving orphaned listeners', async () => {
    const server = new PeerHttpServer({
      getMeta: () => ({
        machineId: 'm-race',
        alias: 'Race Box',
        platform: 'win32',
        version: '0.1.6',
        providers: [],
        lastScanAt: 0
      }),
      getUsage: () => ({
        machineId: 'm-race',
        alias: 'Race Box',
        platform: 'win32',
        version: '0.1.6',
        generatedAt: Date.now(),
        lastScanAt: 0,
        range: { from: 0, to: Date.now() },
        buckets: [],
        totals: {
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          turns: 0,
          sessions: 0
        },
        byProvider: {},
        byModel: {},
        byOrigin: {},
        byProject: {}
      })
    })

    try {
      // Fire overlapping start -> reconfigure -> stop without awaiting between them
      const p1 = server.reconfigure({ enabled: true, host: '127.0.0.1', port: 0, token: 'tok-1' })
      const p2 = server.reconfigure({ enabled: true, host: '127.0.0.1', port: 0, token: 'tok-2' })
      const p3 = server.stop()
      await Promise.all([p1, p2, p3])
      const st = server.getStatus()
      assert.equal(st.running, false)
      assert.equal(st.state, 'stopped')
    } finally {
      await server.stop()
    }
  })

  test('panel coordinator helpers reconcile stale machineId, order requests, serialize mutations, and fall back to execCommand copy', async () => {
    const rec = reconcileSelectedMachine(
      { range: '30d', machineId: 'deleted-peer', origin: 'all', includeSubagents: true },
      [{ machineId: 'local-1' }]
    )
    assert.equal(rec.changed, true)
    assert.equal(rec.query.machineId, 'all')

    const seq = createRequestSequencer()
    const r1 = seq.begin()
    const r2 = seq.begin()
    assert.equal(seq.isCurrent(r1.seq), false)
    assert.equal(seq.isCurrent(r2.seq), true)
    seq.markPendingBackground()
    assert.equal(seq.end().shouldReplayPending, false)
    const done = seq.end()
    assert.equal(done.inFlight, 0)
    assert.equal(done.shouldReplayPending, true)

    const queue = createAsyncQueue()
    const order: string[] = []
    await Promise.all([
      queue.enqueue(async () => {
        await new Promise((r) => setTimeout(r, 15))
        order.push('first')
      }),
      queue.enqueue(async () => {
        order.push('second')
      })
    ])
    assert.deepEqual(order, ['first', 'second'])

    // Copy falls back to execCommand when navigator.clipboard.writeText rejects (sandboxed iframe)
    let copiedText = ''
    let execCalled = false
    const fakeTa = {
      value: '',
      style: {} as Record<string, string>,
      parentNode: null as { removeChild: (n: unknown) => void } | null,
      setAttribute() {},
      focus() {},
      select() {
        copiedText = this.value
      },
      setSelectionRange() {}
    }
    const fakeBody = {
      appendChild(n: unknown) {
        ;(n as typeof fakeTa).parentNode = fakeBody
      },
      removeChild(n: unknown) {
        ;(n as typeof fakeTa).parentNode = null
      }
    }
    const copyRes = await copyTextToClipboard('secret-tok-123', {
      navigator: {
        clipboard: {
          writeText: async () => {
            throw new Error('NotAllowedError')
          }
        }
      },
      document: {
        body: fakeBody,
        createElement: () => fakeTa,
        execCommand: (cmd: string) => {
          execCalled = cmd === 'copy'
          return execCalled
        }
      }
    })
    assert.equal(copyRes.ok, true)
    assert.equal(copyRes.method, 'exec-command')
    assert.equal(copiedText, 'secret-tok-123')
    assert.equal(fakeTa.parentNode, null)

    // Partial failure in savePeerServerWithOptionalToken invokes onTokenSaved and tags err.savedToken
    let onTokenSavedCalled = false
    let caughtErr: (Error & { savedToken?: boolean }) | null = null
    try {
      await savePeerServerWithOptionalToken({
        request: async (method) => {
          if (method === 'peer.updateServer') throw new Error('bind failed')
          return { ok: true }
        },
        machineAlias: 'Desk',
        enabled: true,
        host: '127.0.0.1',
        port: 17831,
        pendingToken: 'new-tok',
        lastGeneratedToken: '',
        onTokenSaved: () => {
          onTokenSavedCalled = true
        }
      })
    } catch (err) {
      caughtErr = err as Error & { savedToken?: boolean }
    }
    assert.equal(onTokenSavedCalled, true)
    assert.equal(caughtErr?.savedToken, true)
  })

  test('normalizeInclusiveUsage and parseFirstTimestampMs handle mixed conventions and zero/empty candidates', () => {
    // Inclusive total with cacheWrite + reasoning
    const inc = normalizeInclusiveUsage({
      inputTokens: 10000,
      cacheReadTokens: 6000,
      cacheWriteTokens: 1000,
      outputTokens: 500,
      reasoningTokens: 200,
      totalTokens: 10500
    })
    assert.equal(inc.inputTokens, 3000)
    assert.equal(inc.outputTokens, 300)

    // Mixed: input inclusive of cache, output disjoint from reasoning (total = 10000 + 500 + 200 = 10700)
    const mixed = decomposeZCodeTokens({
      inputTokens: 10000,
      cacheReadTokens: 8000,
      cacheWriteTokens: 0,
      outputTokens: 500,
      reasoningTokens: 200,
      computedTotalTokens: 10700
    })
    assert.equal(mixed.inputTokens, 2000)
    assert.equal(mixed.outputTokens, 500)

    // ZCode total=0 subtracts both input cache and output reasoning symmetrically
    const noTotal = decomposeZCodeTokens({
      inputTokens: 10000,
      cacheReadTokens: 8000,
      cacheWriteTokens: 0,
      outputTokens: 500,
      reasoningTokens: 200,
      computedTotalTokens: 0
    })
    assert.equal(noTotal.inputTokens, 2000)
    assert.equal(noTotal.outputTokens, 300)

    // parseFirstTimestampMs skips 0 and '' instead of stopping early
    assert.equal(parseFirstTimestampMs([0, '', null, 1798120000], 999), 1798120000000)
  })

  test('MiniMax cross-DB cold vs warm scan preserves colliding autoincrement IDs and avoids session_peers fan-out', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-mm-crossdb-'))
    const dirA = path.join(tmpDir, 'native')
    const dirB = path.join(tmpDir, 'wsl')
    fs.mkdirSync(dirA, { recursive: true })
    fs.mkdirSync(dirB, { recursive: true })
    try {
      const { DatabaseSync } = await import('node:sqlite')
      const makeDb = (dbFile: string, inputTok: number) => {
        const db = new DatabaseSync(dbFile)
        db.exec(`
          CREATE TABLE token_usage (
            id INTEGER PRIMARY KEY,
            session_id TEXT,
            model TEXT,
            input_tokens INTEGER,
            output_tokens INTEGER,
            ts INTEGER
          );
          CREATE TABLE session_peers (
            session_id TEXT,
            workspace_dir TEXT
          );
        `)
        db.exec(`INSERT INTO token_usage (id, session_id, model, input_tokens, output_tokens, ts) VALUES (1, 's1', 'minimax-m2', ${inputTok}, 50, 1798120000000);`)
        // Multiple peer rows for the same session must NOT duplicate the token_usage row
        db.exec(`INSERT INTO session_peers (session_id, workspace_dir) VALUES ('s1', '/repo/a'), ('s1', '/repo/b');`)
        db.close()
      }
      makeDb(path.join(dirA, 'sqlite.db'), 1000)
      makeDb(path.join(dirB, 'sqlite.db'), 2000)

      const discoveredPaths = [
        {
          id: 'mm-native',
          provider: 'minimax' as const,
          path: dirA,
          label: 'MiniMax Native',
          origin: 'external' as const,
          env: 'native',
          custom: false,
          exists: true
        },
        {
          id: 'mm-wsl',
          provider: 'minimax' as const,
          path: dirB,
          label: 'MiniMax WSL',
          origin: 'external' as const,
          env: 'wsl:Ubuntu',
          custom: false,
          exists: true
        }
      ]
      const baseSettings = {
        machineAlias: 'Test',
        enableAntigravity: false,
        enableCodex: false,
        enableKimi: false,
        enableClaude: false,
        disabledProviders: [],
        enableWslScan: true,
        showCostEstimates: false,
        showCostInStatusBar: false,
        refreshIntervalSec: 120,
        customPaths: [],
        peerServerEnabled: false,
        peerServerHost: '127.0.0.1',
        peerServerPort: 17831,
        remotePeers: []
      }

      const cold = await runLocalScan({
        machineId: 'm1',
        platform: process.platform,
        settings: baseSettings,
        cache: {},
        discoveredPaths,
        adapters: [minimaxAdapter]
      })
      const warm = await runLocalScan({
        machineId: 'm1',
        platform: process.platform,
        settings: baseSettings,
        cache: cold.updatedCache,
        discoveredPaths,
        adapters: [minimaxAdapter]
      })

      const coldInput = cold.buckets.reduce((s, b) => s + b.inputTokens, 0)
      const warmInput = warm.buckets.reduce((s, b) => s + b.inputTokens, 0)
      assert.equal(coldInput, 3000)
      assert.equal(warmInput, 3000)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('Cline task_metadata fallback picks earliest model and DSH streams .jsonl.zstd with warm Pass 2 cache hit', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-cline-dsh-'))
    try {
      // 1. Cline earliest-model fallback when api_req_started precedes first model_usage entry
      const taskDir = path.join(tmpDir, 'cline', 'tasks', 'task-early')
      fs.mkdirSync(taskDir, { recursive: true })
      fs.writeFileSync(
        path.join(taskDir, 'task_metadata.json'),
        JSON.stringify({
          model_usage: [
            { ts: 2000, model_id: 'claude-sonnet-4' },
            { ts: 9000, model_id: 'gpt-5' }
          ]
        })
      )
      fs.writeFileSync(
        path.join(taskDir, 'ui_messages.json'),
        JSON.stringify([
          {
            ts: 1500,
            say: 'api_req_started',
            text: JSON.stringify({ tokensIn: 400, tokensOut: 100 })
          }
        ])
      )
      const clineRes = await clineAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [
          {
            id: 'cline-1',
            provider: 'cline',
            path: path.join(tmpDir, 'cline'),
            label: 'Cline',
            origin: 'external',
            env: 'native',
            custom: false,
            exists: true
          }
        ],
        cache: {}
      })
      assert.equal(clineRes.records.length, 1)
      assert.equal(clineRes.records[0]!.model, 'claude-sonnet-4')

      // 2. DSH streaming .jsonl.zstd + Pass 2 warm cache hit when identity.id differs from filename
      const dshRoot = path.join(tmpDir, 'dsh')
      const sessDir = path.join(dshRoot, 'sessions')
      const cacheDir = path.join(dshRoot, 'storages', 'session_projcache', 'sessions')
      fs.mkdirSync(sessDir, { recursive: true })
      fs.mkdirSync(cacheDir, { recursive: true })

      const jsonlLines = [
        JSON.stringify({
          type: 'session',
          id: 'real-sess-id',
          model: 'deepseek-v3',
          timestamp: 1798120000000
        }),
        JSON.stringify({
          type: 'turn_usage',
          turn_id: 't1',
          timestamp: 1798120001000,
          usage: {
            inputTokens: 1000,
            cacheReadTokens: 600,
            cacheWriteTokens: 100,
            outputTokens: 300,
            reasoningTokens: 50,
            totalTokens: 1300
          }
        })
      ].join('\n')
      fs.writeFileSync(
        path.join(sessDir, 'log-file-a.jsonl.zstd'),
        zlib.zstdCompressSync(Buffer.from(jsonlLines, 'utf8'))
      )
      // Projcache file has DIFFERENT filename than identity.id ('real-sess-id') and real DSH record schema
      fs.writeFileSync(
        path.join(cacheDir, 'alias-name.json'),
        JSON.stringify({
          record: {
            identity: { id: 'real-sess-id' },
            rows: {
              tokenUsage: {
                val: {
                  totals: {
                    inputTokens: 1000,
                    outputTokens: 300
                  }
                }
              }
            }
          }
        })
      )

      const dshSource = {
        id: 'dsh-1',
        provider: 'dsh' as const,
        path: dshRoot,
        label: 'DSH',
        origin: 'external' as const,
        env: 'native',
        custom: false,
        exists: true
      }
      const dshCold = await dshAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [dshSource],
        cache: {}
      })
      assert.equal(dshCold.fileCount, 2)
      const dshCacheKeys = Object.keys(dshCold.updatedCacheEntries)
      assert.ok(dshCacheKeys.some((k) => k.includes('session::')))
      assert.ok(dshCacheKeys.some((k) => k.includes('projcache::')))
      assert.equal(dshCold.records.length, 1)
      assert.equal(dshCold.records[0]!.inputTokens, 300) // 1000 - 600 - 100
      assert.equal(dshCold.records[0]!.outputTokens, 250) // 300 - 50

      const dshWarm = await dshAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [dshSource],
        cache: dshCold.updatedCacheEntries
      })
      assert.equal(dshWarm.fileCount, 2)
      assert.equal(dshWarm.records.length, 0)
      assert.equal(Object.keys(dshWarm.updatedCacheEntries).length, 0)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('Codex colliding basenames with distinct session_meta IDs preserve both files on cold and warm scans', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-codex-collide-'))
    try {
      const dir1 = path.join(tmpDir, 'day1')
      const dir2 = path.join(tmpDir, 'day2')
      fs.mkdirSync(dir1, { recursive: true })
      fs.mkdirSync(dir2, { recursive: true })

      const writeRollout = (dir: string, sid: string, inputTok: number) => {
        const lines = [
          JSON.stringify({
            type: 'session_meta',
            timestamp: '2026-12-25T10:00:00Z',
            payload: { id: sid, cwd: '/repo/app' }
          }),
          JSON.stringify({
            type: 'event_msg',
            timestamp: '2026-12-25T10:01:00Z',
            payload: {
              type: 'token_count',
              info: {
                model: 'gpt-5',
                last_token_usage: {
                  input_tokens: inputTok,
                  cached_input_tokens: 0,
                  output_tokens: 50,
                  reasoning_output_tokens: 0
                }
              }
            }
          })
        ].join('\n')
        fs.writeFileSync(path.join(dir, 'rollout-same.jsonl'), lines)
      }
      writeRollout(dir1, 'sess-A', 1000)
      writeRollout(dir2, 'sess-B', 2000)

      const discoveredPaths = [
        {
          id: 'codex-1',
          provider: 'codex' as const,
          path: tmpDir,
          label: 'Codex',
          origin: 'external' as const,
          env: 'native',
          custom: false,
          exists: true
        }
      ]
      const settings = {
        machineAlias: 'Test',
        enableAntigravity: false,
        enableCodex: true,
        enableKimi: false,
        enableClaude: false,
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

      const cold = await runLocalScan({
        machineId: 'm1',
        platform: process.platform,
        settings,
        cache: {},
        discoveredPaths,
        adapters: [codexAdapter]
      })
      const warm = await runLocalScan({
        machineId: 'm1',
        platform: process.platform,
        settings,
        cache: cold.updatedCache,
        discoveredPaths,
        adapters: [codexAdapter]
      })
      assert.equal(cold.buckets.reduce((s, b) => s + b.inputTokens, 0), 3000)
      assert.equal(warm.buckets.reduce((s, b) => s + b.inputTokens, 0), 3000)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('scanSingleFileSources deduplicates shared sessionCount across cached and fresh files', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-claude-sesscount-'))
    try {
      const writeClaude = (name: string, msgId: string) => {
        fs.writeFileSync(
          path.join(tmpDir, name),
          JSON.stringify({
            type: 'assistant',
            sessionId: 'shared-sess',
            timestamp: '2026-12-25T10:00:00Z',
            message: {
              id: msgId,
              model: 'claude-sonnet-4',
              usage: { input_tokens: 100, output_tokens: 20 }
            }
          }) + '\n'
        )
      }
      writeClaude('main.jsonl', 'msg-1')
      writeClaude('sidechain.jsonl', 'msg-2')

      const src = {
        id: 'claude-1',
        provider: 'claude' as const,
        path: tmpDir,
        label: 'Claude',
        origin: 'external' as const,
        env: 'native',
        custom: false,
        exists: true
      }
      const cold = await claudeAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [src],
        cache: {}
      })
      assert.equal(cold.sessionCount, 1)

      const warm = await claudeAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [src],
        cache: cold.updatedCacheEntries
      })
      assert.equal(warm.sessionCount, 1)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('walkFiles supports single-file roots cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-walk-'))
    try {
      const f = path.join(tmpDir, 'single.jsonl')
      fs.writeFileSync(f, '{}\n')
      const matched = walkFiles(f, (name) => name.endsWith('.jsonl'))
      assert.deepEqual(matched, [f])
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('pullRemotePeers aborts immediately on external AbortSignal without waiting for timeout', async () => {
    const hangingServer = http.createServer((_req, _res) => {
      // Intentionally never respond to simulate a slow/unreachable peer during shutdown
    })
    await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', resolve))
    const addr = hangingServer.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    try {
      const ac = new AbortController()
      const startMs = Date.now()
      const pullPromise = pullRemotePeers({
        peers: [
          { id: 'slow-peer', name: 'Slow', baseUrl: `http://127.0.0.1:${port}`, enabled: true }
        ],
        token: 'tok-abort',
        storage: {
          getCached: async () => null,
          setCached: async () => {}
        },
        timeoutMs: 10_000,
        signal: ac.signal
      })

      setTimeout(() => ac.abort(), 60)
      const res = await pullPromise
      const elapsedMs = Date.now() - startMs
      assert.ok(elapsedMs < 1500, `Expected immediate abort (<1500ms), got ${elapsedMs}ms`)
      assert.equal(res.statuses[0]!.error, 'Request aborted')
    } finally {
      await new Promise<void>((resolve) => {
        hangingServer.close(() => resolve())
        if (typeof hangingServer.closeAllConnections === 'function') {
          hangingServer.closeAllConnections()
        }
      })
    }
  })

  test('PeerHttpServer retries transient EADDRINUSE and recovers once port is released', async () => {
    const blocker = http.createServer((_req, res) => {
      res.end('busy')
    })
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const addr = blocker.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    const peerServer = new PeerHttpServer({
      getMeta: () => ({
        machineId: 'm-retry',
        alias: 'Retry Box',
        platform: process.platform,
        version: '0.1.7',
        providers: [],
        lastScanAt: 0
      }),
      getUsage: () => ({
        machineId: 'm-retry',
        alias: 'Retry Box',
        platform: process.platform,
        version: '0.1.7',
        generatedAt: Date.now(),
        lastScanAt: 0,
        range: { from: 0, to: Date.now() },
        buckets: [],
        totals: {
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          turns: 0,
          sessions: 0
        },
        byProvider: {},
        byModel: {},
        byOrigin: {},
        byProject: {}
      })
    })

    try {
      // Release the port 80ms after PeerHttpServer starts binding
      setTimeout(() => {
        blocker.close()
        if (typeof blocker.closeAllConnections === 'function') {
          blocker.closeAllConnections()
        }
      }, 80)

      const st = await peerServer.reconfigure({
        enabled: true,
        host: '127.0.0.1',
        port,
        token: 'tok-retry'
      })
      assert.equal(st.running, true)
      assert.equal(st.state, 'listening')
      assert.equal(st.port, port)
    } finally {
      await peerServer.stop()
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })

  test('two-level cache fingerprinting avoids invalidating historical files in Cline, Kimi, and OpenCode', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-two-level-'))
    try {
      // 1. Cline: editing taskHistory.json for task-2 does NOT invalidate historical task-1
      const clineRoot = path.join(tmpDir, 'cline')
      const stateDir = path.join(clineRoot, 'state')
      const task1Dir = path.join(clineRoot, 'tasks', 'task-1')
      const task2Dir = path.join(clineRoot, 'tasks', 'task-2')
      fs.mkdirSync(stateDir, { recursive: true })
      fs.mkdirSync(task1Dir, { recursive: true })
      fs.mkdirSync(task2Dir, { recursive: true })

      fs.writeFileSync(
        path.join(stateDir, 'taskHistory.json'),
        JSON.stringify([
          { id: 'task-1', workspace: '/repo/one', model: 'claude-sonnet-4', ts: 1798120000000 },
          { id: 'task-2', workspace: '/repo/two', model: 'claude-sonnet-4', ts: 1798120001000 }
        ])
      )
      fs.writeFileSync(
        path.join(task1Dir, 'ui_messages.json'),
        JSON.stringify([{ ts: 1798120000100, say: 'api_req_started', text: JSON.stringify({ tokensIn: 100, tokensOut: 20 }) }])
      )
      fs.writeFileSync(
        path.join(task2Dir, 'ui_messages.json'),
        JSON.stringify([{ ts: 1798120001100, say: 'api_req_started', text: JSON.stringify({ tokensIn: 200, tokensOut: 40 }) }])
      )

      const clineSrc = {
        id: 'cline-1',
        provider: 'cline' as const,
        path: clineRoot,
        label: 'Cline',
        origin: 'external' as const,
        env: 'native',
        custom: false,
        exists: true
      }
      const clineCold = await clineAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [clineSrc],
        cache: {}
      })
      assert.equal(clineCold.records.length, 2)

      // Mutate taskHistory.json for task-2 only (adding a new task-3 & updating task-2 workspace)
      fs.writeFileSync(
        path.join(stateDir, 'taskHistory.json'),
        JSON.stringify([
          { id: 'task-1', workspace: '/repo/one', model: 'claude-sonnet-4', ts: 1798120000000 },
          { id: 'task-2', workspace: '/repo/two-renamed', model: 'claude-sonnet-4', ts: 1798120001000 },
          { id: 'task-3', workspace: '/repo/three', model: 'gpt-5', ts: 1798120002000 }
        ])
      )
      const clineWarm = await clineAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [clineSrc],
        cache: clineCold.updatedCacheEntries
      })
      // Only task-2 invalidated; historical task-1 stayed cached without re-parsing!
      assert.equal(clineWarm.records.length, 1)
      assert.equal(clineWarm.records[0]!.sessionId, 'task-2')
      assert.equal(clineWarm.records[0]!.projectName, 'two-renamed')

      // 2. Kimi: adding a new project to kimi.json does NOT invalidate historical Kimi session
      const kimiRoot = path.join(tmpDir, 'kimi')
      const proj1Path = '/repos/alpha'
      const proj1Hash = crypto.createHash('md5').update(proj1Path, 'utf8').digest('hex')
      const kimiSessDir = path.join(kimiRoot, 'sessions', proj1Hash, 'sess-alpha')
      fs.mkdirSync(kimiSessDir, { recursive: true })
      fs.writeFileSync(
        path.join(kimiRoot, 'kimi.json'),
        JSON.stringify({ work_dirs: [{ path: proj1Path }] })
      )
      fs.writeFileSync(
        path.join(kimiSessDir, 'wire.jsonl'),
        JSON.stringify({
          type: 'usage.record',
          id: 'u1',
          time: 1798120000000,
          model: 'kimi-k3',
          usage: { inputOther: 300, output: 60 }
        }) + '\n'
      )

      const kimiSrc = {
        id: 'kimi-1',
        provider: 'kimi' as const,
        path: path.join(kimiRoot, 'sessions'),
        label: 'Kimi',
        origin: 'external' as const,
        env: 'native',
        custom: false,
        exists: true
      }
      const kimiCold = await kimiAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [kimiSrc],
        cache: {}
      })
      assert.equal(kimiCold.records.length, 1)

      // Append an unrelated second project to kimi.json
      fs.writeFileSync(
        path.join(kimiRoot, 'kimi.json'),
        JSON.stringify({ work_dirs: [{ path: proj1Path }, { path: '/repos/beta' }] })
      )
      const kimiWarm = await kimiAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [kimiSrc],
        cache: kimiCold.updatedCacheEntries
      })
      assert.equal(kimiWarm.records.length, 0)
      assert.equal(Object.keys(kimiWarm.updatedCacheEntries).length, 0)

      // 3. OpenCode: inserting a new row into opencode.db does NOT re-parse unchanged legacy JSON,
      //    while migrating that legacy msgId into opencode.db DOES invalidate & suppress it.
      const ocRoot = path.join(tmpDir, 'opencode')
      const msgDir = path.join(ocRoot, 'storage', 'message', 'ses-leg')
      fs.mkdirSync(msgDir, { recursive: true })
      const dbPath = path.join(ocRoot, 'opencode.db')
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      `)
      db.exec(`INSERT INTO session (id, directory) VALUES ('ses-db', '/repo/db');`)
      db.exec(
        `INSERT INTO message (id, session_id, time_created, data) VALUES ('msg-db-1', 'ses-db', 1798120000000, '${JSON.stringify({ role: 'assistant', modelID: 'claude-sonnet-4', tokens: { input: 500, output: 100 } })}');`
      )
      db.close()

      fs.writeFileSync(
        path.join(msgDir, 'msg-leg-1.json'),
        JSON.stringify({
          id: 'msg-leg-1',
          sessionID: 'ses-leg',
          role: 'assistant',
          modelID: 'claude-sonnet-4',
          time: { created: 1798120000000 },
          tokens: { input: 250, output: 50 }
        })
      )

      const ocSrc = {
        id: 'oc-1',
        provider: 'opencode' as const,
        path: ocRoot,
        label: 'OpenCode',
        origin: 'external' as const,
        env: 'native',
        custom: false,
        exists: true
      }
      const ocCold = await opencodeAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [ocSrc],
        cache: {}
      })
      assert.equal(ocCold.records.length, 2) // 1 DB + 1 legacy

      // Add a new unrelated message to opencode.db
      const db2 = new DatabaseSync(dbPath)
      db2.exec(
        `INSERT INTO message (id, session_id, time_created, data) VALUES ('msg-db-2', 'ses-db', 1798120005000, '${JSON.stringify({ role: 'assistant', modelID: 'claude-sonnet-4', tokens: { input: 600, output: 120 } })}');`
      )
      db2.close()

      const ocWarmUnrelated = await opencodeAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [ocSrc],
        cache: ocCold.updatedCacheEntries
      })
      // DB re-parsed (2 DB msgs), legacy msg-leg-1 stayed a cache hit (0 legacy records re-parsed!)
      assert.equal(ocWarmUnrelated.records.length, 2)
      assert.ok(ocWarmUnrelated.records.every((r) => r.sessionId === 'ses-db'))
      assert.ok(ocWarmUnrelated.cachedBuckets.some((b) => b.sessionIds.includes('ses-leg')))

      // Now migrate msg-leg-1 into opencode.db -> legacy JSON MUST invalidate and emit 0 duplicate buckets
      const db3 = new DatabaseSync(dbPath)
      db3.exec(
        `INSERT INTO message (id, session_id, time_created, data) VALUES ('msg-leg-1', 'ses-leg', 1798120000000, '${JSON.stringify({ role: 'assistant', modelID: 'claude-sonnet-4', tokens: { input: 250, output: 50 } })}');`
      )
      db3.close()

      const mergedCache = { ...ocCold.updatedCacheEntries, ...ocWarmUnrelated.updatedCacheEntries }
      const ocAfterMigrate = await opencodeAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [ocSrc],
        cache: mergedCache
      })
      // msg-leg-1 is now in DB only; legacy cachedBuckets must NOT still carry ses-leg
      assert.equal(ocAfterMigrate.cachedBuckets.some((b) => b.sessionIds.includes('ses-leg')), false)
      assert.equal(
        ocAfterMigrate.records.filter((r) => r.dedupKey.includes('msg-leg-1')).length,
        1
      )

      // 4. OpenCode transient legacy JSON read failure during DB migration must NOT commit root cache
      const ocRoot2 = path.join(tmpDir, 'opencode-transient')
      const msgDir2 = path.join(ocRoot2, 'storage', 'message', 'ses-t')
      fs.mkdirSync(msgDir2, { recursive: true })
      const dbPath2 = path.join(ocRoot2, 'opencode.db')
      const initDb2 = new DatabaseSync(dbPath2)
      initDb2.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      `)
      initDb2.close()

      const msgFile2 = path.join(msgDir2, 'msg-t-1.json')
      const validLegacyJson = JSON.stringify({
        id: 'msg-t-1',
        sessionID: 'ses-t',
        role: 'assistant',
        modelID: 'claude-sonnet-4',
        time: { created: 1798120000000 },
        tokens: { input: 300, output: 50 }
      })
      fs.writeFileSync(msgFile2, validLegacyJson)
      const ocSrc2 = {
        id: 'oc-2',
        provider: 'opencode' as const,
        path: ocRoot2,
        label: 'OpenCode Transient',
        origin: 'external' as const,
        env: 'native',
        custom: false,
        exists: true
      }

      const tCold = await opencodeAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [ocSrc2],
        cache: {}
      })
      assert.equal(tCold.records.length, 1)

      // Migrate msg-t-1 into SQLite while legacy JSON temporarily throws on JSON.parse (simulated via invalid JSON with same stat mtime/size restored after)
      const origStat = fs.statSync(msgFile2)
      const migDb = new DatabaseSync(dbPath2)
      migDb.exec(
        `INSERT INTO message (id, session_id, time_created, data) VALUES ('msg-t-1', 'ses-t', 1798120000000, '${JSON.stringify({ role: 'assistant', modelID: 'claude-sonnet-4', tokens: { input: 300, output: 50 } })}');`
      )
      migDb.close()

      // Simulate transient read failure on msgFile2 during migration scan
      const origReadFileSync = fs.readFileSync
      let failOnce = true
      ;(fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = ((
        p: fs.PathOrFileDescriptor,
        opts?: unknown
      ) => {
        if (failOnce && typeof p === 'string' && path.resolve(p) === path.resolve(msgFile2)) {
          throw new Error('EBUSY simulated transient read failure')
        }
        return origReadFileSync(p, opts as never)
      }) as typeof fs.readFileSync

      let tDuringFail: Awaited<ReturnType<typeof opencodeAdapter.scan>>
      try {
        tDuringFail = await opencodeAdapter.scan({
          machineId: 'm1',
          platform: process.platform,
          sources: [ocSrc2],
          cache: tCold.updatedCacheEntries
        })
      } finally {
        failOnce = false
        ;(fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = origReadFileSync
      }

      // Root key must NOT have been committed during the failed scan
      assert.equal(
        Object.keys(tDuringFail.updatedCacheEntries).some((k) =>
          k.startsWith('opencode-leg-root::')
        ),
        false
      )

      // Next scan with transient error cleared must revalidate msg-t-1 and emit zero legacy duplicates
      const cacheAfterFail = Object.fromEntries(
        tDuringFail.activeFileKeys.map((k) => [
          k,
          tDuringFail.updatedCacheEntries[k] ?? tCold.updatedCacheEntries[k]!
        ])
      )
      assert.equal(origStat.size, fs.statSync(msgFile2).size)
      const tRecovered = await opencodeAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [ocSrc2],
        cache: cacheAfterFail
      })
      const sesTCount = tRecovered.cachedBuckets.filter((b) =>
        b.sessionIds.includes('ses-t')
      ).length
      assert.equal(sesTCount, 1)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
