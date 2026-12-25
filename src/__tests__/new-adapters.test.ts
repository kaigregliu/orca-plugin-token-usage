import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { geminiCliAdapter } from '../adapters/gemini-cli.ts'
import { grokAdapter } from '../adapters/grok.ts'
import { hermesAdapter } from '../adapters/hermes.ts'
import { minimaxAdapter } from '../adapters/minimax.ts'
import { mimocodeAdapter, opencodeAdapter } from '../adapters/opencode-sqlite.ts'
import { type OrcaEnrichmentData, buildOrcaFallbackBuckets } from '../adapters/orca-fallback.ts'
import { zcodeAdapter } from '../adapters/zcode.ts'
import { runLocalScan } from '../aggregator.ts'
import { assertStrictJson } from '../json.ts'
import { discoverLocalPaths } from '../paths.ts'
import { cloneDefaultPricing, estimateCostUsd, resolveModelPricing } from '../pricing.ts'
import { LOCAL_PROVIDER_IDS } from '../providers.ts'
import type { DiscoveredSourcePath, PluginSettingsState } from '../types.ts'
import * as workerMain from '../worker.ts'

function mkSource(
  provider: DiscoveredSourcePath['provider'],
  sourcePath: string,
  overrides: Partial<DiscoveredSourcePath> = {}
): DiscoveredSourcePath {
  return {
    id: `${provider}:test:0`,
    provider,
    path: sourcePath,
    label: provider,
    origin: 'external',
    env: 'native',
    custom: false,
    exists: true,
    ...overrides
  }
}

describe('New harness adapters (Grok, OpenCode, MiMo, ZCode, Hermes, MiniMax, Gemini CLI)', () => {
  test('Grok Build adapter decomposes inclusive input/output tokens, resolves workspace fallbacks, and supports session summary fallback', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-grok-'))
    try {
      // Session 1: turns with modelUsage + companion summary.json + parent_session_id
      const s1Dir = path.join(tmpRoot, 'proj-group-1', 'grok-sess-1')
      fs.mkdirSync(s1Dir, { recursive: true })
      fs.writeFileSync(
        path.join(s1Dir, 'summary.json'),
        JSON.stringify({
          current_model_id: 'grok-4.7',
          parent_session_id: 'grok-parent-0',
          info: { cwd: '/repos/alpha-app' }
        }),
        'utf8'
      )
      fs.writeFileSync(
        path.join(s1Dir, 'usage.json'),
        JSON.stringify({
          sessionId: 'grok-sess-1',
          updatedAt: '2026-12-20T10:00:00.000Z',
          turns: [
            {
              turnNumber: 1,
              endedAt: '2026-12-20T09:59:00.000Z',
              primaryModelId: 'grok-4.7',
              inputTokens: 10000,
              outputTokens: 1200,
              cachedReadTokens: 7000,
              cacheCreationTokens: 500,
              reasoningTokens: 400,
              totalTokens: 11200,
              modelUsage: {
                'grok-4.7': {
                  inputTokens: 10000,
                  outputTokens: 1200,
                  cachedReadTokens: 7000,
                  cacheCreationTokens: 500,
                  reasoningTokens: 400,
                  totalTokens: 11200
                }
              }
            },
            {
              turnNumber: 2,
              endedAt: '2026-12-20T10:00:00.000Z',
              primaryModelId: 'grok-code-fast',
              inputTokens: 2000,
              outputTokens: 300,
              cachedReadTokens: 500,
              cacheCreationTokens: 0,
              reasoningTokens: 50,
              totalTokens: 2300
            }
          ]
        }),
        'utf8'
      )

      // Session 2: empty turns -> fallback to session summary + .cwd fallback
      const s2Group = path.join(tmpRoot, 'group-cwd')
      const s2Dir = path.join(s2Group, 'grok-sess-2')
      fs.mkdirSync(s2Dir, { recursive: true })
      fs.writeFileSync(path.join(s2Group, '.cwd'), '/repos/beta-service\n', 'utf8')
      fs.writeFileSync(
        path.join(s2Dir, 'usage.json'),
        JSON.stringify({
          sessionId: 'grok-sess-2',
          updatedAt: '2026-12-20T11:00:00.000Z',
          turns: [],
          session: {
            primaryModelId: 'grok-4',
            inputTokens: 5000,
            outputTokens: 600,
            cachedReadTokens: 3000,
            cacheCreationTokens: 0,
            reasoningTokens: 100,
            totalTokens: 5600
          }
        }),
        'utf8'
      )

      // Session 3: URL-encoded parent folder fallback
      const encodedGroup = path.join(tmpRoot, encodeURIComponent('/repos/gamma-tool'))
      const s3Dir = path.join(encodedGroup, 'grok-sess-3')
      fs.mkdirSync(s3Dir, { recursive: true })
      fs.writeFileSync(
        path.join(s3Dir, 'usage.json'),
        JSON.stringify({
          sessionId: 'grok-sess-3',
          updatedAt: '2026-12-20T12:00:00.000Z',
          turns: [
            {
              turnNumber: 1,
              primaryModelId: 'grok-4.7',
              inputTokens: 1000,
              outputTokens: 100,
              cachedReadTokens: 0,
              cacheCreationTokens: 0,
              reasoningTokens: 0
            }
          ]
        }),
        'utf8'
      )

      const cold = await grokAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('grok', tmpRoot)],
        cache: {}
      })
      assert.equal(cold.fileCount, 3)
      assert.equal(cold.sessionCount, 3)
      assert.equal(cold.records.length, 4)

      const t1 = cold.records.find((r) => r.dedupKey === 'grok:grok-sess-1:1:grok-4.7')!
      assert.ok(t1)
      assert.equal(t1.inputTokens, 2500)
      assert.equal(t1.cacheReadTokens, 7000)
      assert.equal(t1.cacheWriteTokens, 500)
      assert.equal(t1.outputTokens, 800)
      assert.equal(t1.reasoningTokens, 400)
      assert.equal(t1.projectName, 'alpha-app')
      assert.equal(t1.parentSessionId, 'grok-parent-0')
      assert.equal(t1.granularity, 'turn')

      const t2 = cold.records.find((r) => r.dedupKey === 'grok:grok-sess-1:2:grok-code-fast')!
      assert.ok(t2)
      assert.equal(t2.inputTokens, 1500)
      assert.equal(t2.outputTokens, 250)

      const s2 = cold.records.find((r) => r.sessionId === 'grok-sess-2')!
      assert.equal(s2.granularity, 'summary')
      assert.equal(s2.projectName, 'beta-service')
      assert.equal(s2.inputTokens, 2000)
      assert.equal(s2.cacheReadTokens, 3000)
      assert.equal(s2.outputTokens, 500)
      assert.equal(s2.reasoningTokens, 100)

      const s3 = cold.records.find((r) => r.sessionId === 'grok-sess-3')!
      assert.equal(s3.projectName, 'gamma-tool')

      // Warm cache hit
      const warm = await grokAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('grok', tmpRoot)],
        cache: cold.updatedCacheEntries
      })
      assert.equal(warm.records.length, 0)
      assert.equal(warm.cachedBuckets.length, 4)

      // Direct usage.json file path works too
      const direct = await grokAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('grok', path.join(s1Dir, 'usage.json'))],
        cache: {}
      })
      assert.equal(direct.records.length, 2)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('OpenCode & MiMo Code adapters read WAL SQLite disjoint tokens and deduplicate legacy JSON', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-oc-'))
    try {
      const ocDir = path.join(tmpRoot, 'opencode')
      fs.mkdirSync(ocDir, { recursive: true })
      const ocDbPath = path.join(ocDir, 'opencode.db')
      const db = new DatabaseSync(ocDbPath)
      db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;')
      db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT);')
      db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);')

      db.prepare('INSERT INTO session VALUES (?, ?, ?)').run('oc-s1', null, '/repos/oc-app')
      db.prepare('INSERT INTO session VALUES (?, ?, ?)').run('oc-s2', 'oc-s1', '/repos/oc-app')

      // Verified disjoint math: 1 + 176 + 0 + 9282 + 12572 = 22031
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
        'msg-db-1',
        'oc-s1',
        1797760000000,
        JSON.stringify({
          role: 'assistant',
          modelID: 'claude-sonnet-4',
          time: { created: 1797760000000, completed: 1797760005000 },
          tokens: {
            input: 1,
            output: 9282,
            reasoning: 12572,
            cache: { read: 176, write: 0 }
          }
        })
      )
      // User message must be skipped
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
        'msg-user-1',
        'oc-s1',
        1797760000000,
        JSON.stringify({ role: 'user', tokens: { input: 500, output: 0 } })
      )
      // Subagent message
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
        'msg-sub-1',
        'oc-s2',
        1797760010000,
        JSON.stringify({
          role: 'assistant',
          model: 'deepseek-v4',
          tokens: { input: 400, output: 100, reasoning: 50, cache: { read: 200, write: 10 } }
        })
      )

      // Legacy JSON storage: one duplicate of msg-db-1 (must be skipped) and one legacy-only msg
      const legacyMsgDir = path.join(ocDir, 'storage', 'message', 'oc-legacy-s')
      const legacySessDir = path.join(ocDir, 'storage', 'session', 'proj')
      fs.mkdirSync(legacyMsgDir, { recursive: true })
      fs.mkdirSync(legacySessDir, { recursive: true })
      fs.writeFileSync(
        path.join(legacySessDir, 'oc-legacy-s.json'),
        JSON.stringify({ id: 'oc-legacy-s', directory: '/repos/legacy-proj', parentID: 'oc-s1' }),
        'utf8'
      )
      fs.writeFileSync(
        path.join(legacyMsgDir, 'msg-db-1.json'),
        JSON.stringify({
          id: 'msg-db-1',
          sessionID: 'oc-s1',
          role: 'assistant',
          modelID: 'claude-sonnet-4',
          tokens: { input: 1, output: 9282, reasoning: 12572, cache: { read: 176, write: 0 } }
        }),
        'utf8'
      )
      fs.writeFileSync(
        path.join(legacyMsgDir, 'msg-legacy-only.json'),
        JSON.stringify({
          id: 'msg-legacy-only',
          sessionID: 'oc-legacy-s',
          role: 'assistant',
          modelID: 'gpt-5',
          time: { completed: 1797760020000 },
          tokens: { input: 300, output: 80, reasoning: 0, cache: { read: 500, write: 0 } }
        }),
        'utf8'
      )

      try {
        const cold = await opencodeAdapter.scan({
          machineId: 'm1',
          platform: process.platform,
          sources: [mkSource('opencode', ocDir)],
          cache: {}
        })
        assert.equal(cold.records.length, 3)

        const m1 = cold.records.find((r) => r.dedupKey === 'opencode:oc-s1:msg-db-1')!
        assert.equal(m1.inputTokens, 1)
        assert.equal(m1.cacheReadTokens, 176)
        assert.equal(m1.cacheWriteTokens, 0)
        assert.equal(m1.outputTokens, 9282)
        assert.equal(m1.reasoningTokens, 12572)
        assert.equal(m1.projectName, 'oc-app')

        const sub = cold.records.find((r) => r.dedupKey === 'opencode:oc-s2:msg-sub-1')!
        assert.equal(sub.parentSessionId, 'oc-s1')
        assert.equal(sub.model, 'deepseek-v4')

        const legacy = cold.records.find(
          (r) => r.dedupKey === 'opencode:oc-legacy-s:msg-legacy-only'
        )!
        assert.ok(legacy)
        assert.equal(legacy.projectName, 'legacy-proj')
        assert.equal(legacy.parentSessionId, 'oc-s1')

        // Warm scan keeps exact 3 buckets without re-emitting duplicate msg-db-1.json
        const warm = await opencodeAdapter.scan({
          machineId: 'm1',
          platform: process.platform,
          sources: [mkSource('opencode', ocDir)],
          cache: cold.updatedCacheEntries
        })
        assert.equal(warm.records.length, 0)
        assert.equal(warm.cachedBuckets.length, 3)
      } finally {
        db.close()
      }

      // MiMo Code uses mimocode.db and does not scan legacy JSON
      const mimoDir = path.join(tmpRoot, 'mimocode')
      fs.mkdirSync(mimoDir, { recursive: true })
      const mimoDb = new DatabaseSync(path.join(mimoDir, 'mimocode.db'))
      mimoDb.exec('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT);')
      mimoDb.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);')
      mimoDb.prepare('INSERT INTO session VALUES (?, ?, ?)').run('mimo-s1', null, '/repos/mimo-proj')
      mimoDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
        'mimo-msg-1',
        'mimo-s1',
        1797760030000,
        JSON.stringify({
          role: 'assistant',
          modelID: 'mimo-v2-pro',
          tokens: { input: 600, output: 150, reasoning: 40, cache: { read: 1200, write: 0 } }
        })
      )
      mimoDb.close()

      const mimoRes = await mimocodeAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('mimocode', mimoDir)],
        cache: {}
      })
      assert.equal(mimoRes.records.length, 1)
      assert.equal(mimoRes.records[0]!.provider, 'mimocode')
      assert.equal(mimoRes.records[0]!.dedupKey, 'mimocode:mimo-s1:mimo-msg-1')
      assert.equal(mimoRes.records[0]!.projectName, 'mimo-proj')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('GLM / ZCode adapter handles inclusive and disjoint token accounting accurately', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-zcode-'))
    try {
      const dbPath = path.join(tmpRoot, 'db.sqlite')
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          parent_id TEXT,
          directory TEXT,
          owner_project_path TEXT
        );
        CREATE TABLE model_usage (
          id TEXT PRIMARY KEY,
          session_id TEXT,
          turn_id TEXT,
          provider_id TEXT,
          model_id TEXT,
          started_at INTEGER,
          completed_at INTEGER,
          input_tokens INTEGER,
          output_tokens INTEGER,
          reasoning_tokens INTEGER,
          cache_creation_input_tokens INTEGER,
          cache_read_input_tokens INTEGER,
          provider_total_tokens INTEGER,
          computed_total_tokens INTEGER
        );
      `)

      db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run(
        'z-s1',
        'z-parent',
        '/repos/fallback-dir',
        '/repos/owner-proj'
      )

      // Real ZCode inclusive row: 25206 + 1848 = 27054, cache_read = 18880 -> input = 6326
      db.prepare('INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'mu-1',
        'z-s1',
        't-1',
        'zhipu',
        'glm-5',
        1797760000000,
        1797760005000,
        25206,
        1848,
        348,
        0,
        18880,
        27054,
        27054
      )

      // Disjoint row where rawInput + rawOutput < computedTotal (reasoning/cache not included)
      db.prepare('INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'mu-2',
        'z-s1',
        't-2',
        'zhipu',
        'glm-4.7',
        1797760010000,
        1797760015000,
        5000,
        500,
        200,
        2000,
        1000,
        8700,
        8700
      )
      db.close()

      const res = await zcodeAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('zcode', tmpRoot)],
        cache: {}
      })
      assert.equal(res.records.length, 2)

      const r1 = res.records.find((r) => r.dedupKey === 'zcode:mu-1')!
      assert.equal(r1.inputTokens, 25206 - 18880)
      assert.equal(r1.cacheReadTokens, 18880)
      assert.equal(r1.outputTokens, 1848 - 348)
      assert.equal(r1.reasoningTokens, 348)
      assert.equal(r1.projectName, 'owner-proj')
      assert.equal(r1.parentSessionId, 'z-parent')

      // Disjoint row: 5000 >= 3000 (cache) and 500 >= 200 (reasoning), yet total is 8700 !== 5500 -> keep disjoint!
      const r2 = res.records.find((r) => r.dedupKey === 'zcode:mu-2')!
      assert.equal(r2.inputTokens, 5000)
      assert.equal(r2.cacheReadTokens, 1000)
      assert.equal(r2.cacheWriteTokens, 2000)
      assert.equal(r2.outputTokens, 500)
      assert.equal(r2.reasoningTokens, 200)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('Hermes Agent adapter reads session_model_usage and falls back to sessions without double-counting', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-hermes-'))
    try {
      const dbPath = path.join(tmpRoot, 'state.db')
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          model TEXT,
          parent_session_id TEXT,
          cwd TEXT,
          git_branch TEXT,
          started_at REAL,
          last_activity_at REAL,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cache_read_tokens INTEGER,
          cache_write_tokens INTEGER,
          reasoning_tokens INTEGER
        );
        CREATE TABLE session_model_usage (
          session_id TEXT,
          model TEXT,
          billing_provider TEXT,
          billing_base_url TEXT,
          billing_mode TEXT,
          task TEXT,
          api_call_count INTEGER,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cache_read_tokens INTEGER,
          cache_write_tokens INTEGER,
          reasoning_tokens INTEGER,
          first_seen REAL,
          last_seen REAL
        );
      `)
      // Session 1 has both sessions & session_model_usage main (task='') + aux (task='compression') rows
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'h-s1',
        'glm-5',
        'h-parent',
        '/repos/hermes-proj',
        'feat/agent',
        1797760000,
        1797760100,
        99999,
        99999,
        0,
        0,
        0
      )
      db.prepare(
        'INSERT INTO session_model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        'h-s1',
        'glm-5',
        'zhipu',
        'https://open.bigmodel.cn',
        'api',
        '',
        4,
        1200,
        350,
        4000,
        200,
        150,
        1797760000,
        1797760100
      )
      db.prepare(
        'INSERT INTO session_model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        'h-s1',
        'glm-5',
        'zhipu',
        'https://open.bigmodel.cn',
        'api',
        'compression',
        1,
        500,
        100,
        0,
        0,
        0,
        1797760110,
        1797760120
      )
      // Session 2 is a gateway session with main usage in sessions AND an aux title_generation row in session_model_usage
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'h-s2',
        'deepseek-v4',
        null,
        '/repos/hermes-legacy',
        'main',
        1797760200,
        1797760300,
        800,
        200,
        100,
        0,
        50
      )
      db.prepare(
        'INSERT INTO session_model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        'h-s2',
        'deepseek-v4',
        'deepseek',
        '',
        'api',
        'title_generation',
        1,
        120,
        30,
        0,
        0,
        0,
        1797760250,
        1797760260
      )
      db.close()

      const res = await hermesAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('hermes', tmpRoot)],
        cache: {}
      })
      // 3 rows from session_model_usage (h-s1 main, h-s1 compression, h-s2 aux) + 1 fallback main row for h-s2
      assert.equal(res.records.length, 4)
      assert.equal(res.sessionCount, 2)

      const s1Main = res.records.find((r) => r.sessionId === 'h-s1' && r.inputTokens === 1200)!
      assert.equal(s1Main.cacheReadTokens, 4000)
      assert.equal(s1Main.cacheWriteTokens, 200)
      // Hermes output_tokens (350) is inclusive of reasoning_tokens (150) -> disjoint output = 200
      assert.equal(s1Main.outputTokens, 200)
      assert.equal(s1Main.reasoningTokens, 150)
      assert.equal(s1Main.branch, 'feat/agent')
      assert.equal(s1Main.parentSessionId, 'h-parent')
      assert.equal(s1Main.granularity, 'turn')
      assert.equal(s1Main.timestampMs, 1797760100000)

      const s1Comp = res.records.find((r) => r.sessionId === 'h-s1' && r.inputTokens === 500)!
      assert.equal(s1Comp.outputTokens, 100)

      const s2Main = res.records.find((r) => r.dedupKey === 'hermes:h-s2:deepseek-v4')!
      assert.equal(s2Main.inputTokens, 800)
      assert.equal(s2Main.outputTokens, 150) // 200 - 50 reasoning
      assert.equal(s2Main.reasoningTokens, 50)
      assert.equal(s2Main.projectName, 'hermes-legacy')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('MiniMax Code adapter skips opencode framework rows when OpenCode DB is active and invalidates cache when toggled', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-minimax-'))
    try {
      const mmDir = path.join(tmpRoot, 'minimax')
      const ocDir = path.join(tmpRoot, 'opencode')
      fs.mkdirSync(mmDir, { recursive: true })
      fs.mkdirSync(ocDir, { recursive: true })

      const mmDb = new DatabaseSync(path.join(mmDir, 'sqlite.db'))
      mmDb.exec(`
        CREATE TABLE sessions (session_id TEXT PRIMARY KEY, workspace_dir TEXT, parent_session_id TEXT);
        CREATE TABLE session_peers (session_id TEXT PRIMARY KEY, parent_session_id TEXT);
        CREATE TABLE token_usage (
          id INTEGER PRIMARY KEY,
          session_id TEXT,
          turn_id TEXT,
          framework_type TEXT,
          model TEXT,
          input_tokens INTEGER,
          output_tokens INTEGER,
          reasoning_tokens INTEGER,
          cache_read_tokens INTEGER,
          cache_write_tokens INTEGER,
          ts INTEGER
        );
      `)
      mmDb.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('mm-s1', '/repos/mm-app', null)
      mmDb.prepare('INSERT INTO token_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        1,
        'mm-s1',
        'msg_shared_1',
        'opencode',
        'minimax-m2.7',
        500,
        200,
        50,
        1000,
        0,
        1797760000000
      )
      mmDb.prepare('INSERT INTO token_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        2,
        'mm-s1',
        'mm_native_turn',
        'minimax',
        'minimax-m2.7',
        300,
        100,
        25,
        400,
        10,
        1797760010000
      )
      mmDb.close()

      // Matching OpenCode DB with the mirrored msg_shared_1
      const ocDb = new DatabaseSync(path.join(ocDir, 'opencode.db'))
      ocDb.exec('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT);')
      ocDb.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);')
      ocDb.prepare('INSERT INTO session VALUES (?, ?, ?)').run('mm-s1', null, '/repos/mm-app')
      ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
        'msg_shared_1',
        'mm-s1',
        1797760000000,
        JSON.stringify({
          role: 'assistant',
          modelID: 'minimax-m2.7',
          tokens: { input: 500, output: 200, reasoning: 50, cache: { read: 1000, write: 0 } }
        })
      )
      ocDb.close()

      // Direct adapter test: hasActiveOpenCodeDb=true skips framework_type='opencode'
      const withGuard = await minimaxAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('minimax', mmDir)],
        cache: {},
        hasActiveOpenCodeDb: true
      })
      assert.equal(withGuard.records.length, 1)
      assert.equal(withGuard.records[0]?.timestampMs, 1797760010000)
      assert.equal(withGuard.records[0]?.projectName, 'mm-app')
      assert.equal(withGuard.records[0]!.dedupKey, 'minimax:2')

      // Toggling hasActiveOpenCodeDb=false MUST invalidate cache and return both rows
      const withoutGuard = await minimaxAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('minimax', mmDir)],
        cache: withGuard.updatedCacheEntries,
        hasActiveOpenCodeDb: false
      })
      assert.equal(withoutGuard.records.length, 2)

      // End-to-end runLocalScan: both enabled -> zero double counting (1 from opencode + 1 native from minimax)
      const baseSettings: PluginSettingsState = {
        machineAlias: 'Test',
        enableAntigravity: false,
        enableCodex: false,
        enableKimi: false,
        enableClaude: false,
        disabledProviders: ['grok', 'zcode', 'hermes', 'mimocode', 'gemini'],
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
      const discovered = [mkSource('opencode', ocDir), mkSource('minimax', mmDir)]
      const scanBoth = await runLocalScan({
        machineId: 'm1',
        platform: process.platform,
        settings: baseSettings,
        cache: {},
        discoveredPaths: discovered
      })
      const totalBoth = scanBoth.buckets.reduce(
        (sum, b) =>
          sum + b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.outputTokens + b.reasoningTokens,
        0
      )
      // OpenCode: 500+200+50+1000=1750; MiniMax native only: 300+100+25+400+10=835 -> 2585
      assert.equal(totalBoth, 2585)

      // Disabling OpenCode -> MiniMax cache invalidates and picks up the opencode row too -> still 2585!
      const scanMiniMaxOnly = await runLocalScan({
        machineId: 'm1',
        platform: process.platform,
        settings: {
          ...baseSettings,
          disabledProviders: [...baseSettings.disabledProviders, 'opencode']
        },
        cache: scanBoth.updatedCache,
        discoveredPaths: discovered
      })
      const totalMiniMaxOnly = scanMiniMaxOnly.buckets.reduce(
        (sum, b) =>
          sum + b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.outputTokens + b.reasoningTokens,
        0
      )
      assert.equal(totalMiniMaxOnly, 2585)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('Gemini CLI adapter parses chats/session-*.json, resolves .project_root, and decomposes cached/tool/thoughts tokens', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-gemini-'))
    try {
      const projHashDir = path.join(tmpRoot, 'proj-hash-abc')
      const chatsDir = path.join(projHashDir, 'chats')
      fs.mkdirSync(chatsDir, { recursive: true })
      fs.writeFileSync(path.join(projHashDir, '.project_root'), '/repos/gemini-demo\n', 'utf8')

      const sessionFile = path.join(chatsDir, 'session-2026-12-20.json')
      fs.writeFileSync(
        sessionFile,
        JSON.stringify({
          sessionId: 'gem-sess-1',
          startTime: '2026-12-20T08:00:00.000Z',
          lastUpdated: '2026-12-20T08:05:00.000Z',
          messages: [
            { id: 'u1', type: 'user', content: 'hi' },
            {
              id: 'g1',
              type: 'gemini',
              model: 'gemini-2.5-pro',
              timestamp: '2026-12-20T08:01:00.000Z',
              tokens: {
                input: 12000,
                cached: 9000,
                output: 400,
                tool: 150,
                thoughts: 300
              }
            }
          ]
        }),
        'utf8'
      )

      const cold = await geminiCliAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('gemini', tmpRoot)],
        cache: {}
      })
      assert.equal(cold.records.length, 1)
      const r = cold.records[0]!
      assert.equal(r.provider, 'gemini')
      assert.equal(r.sessionId, 'gem-sess-1')
      assert.equal(r.projectName, 'gemini-demo')
      assert.equal(r.inputTokens, 3150) // (12000 - 9000 cached) + 150 tool prompt tokens
      assert.equal(r.cacheReadTokens, 9000)
      assert.equal(r.cacheWriteTokens, 0)
      assert.equal(r.outputTokens, 400)
      assert.equal(r.reasoningTokens, 300)
      assert.equal(r.dedupKey, 'gemini:gem-sess-1:g1')

      // Warm cache hit
      const warm = await geminiCliAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('gemini', tmpRoot)],
        cache: cold.updatedCacheEntries
      })
      assert.equal(warm.records.length, 0)
      assert.equal(warm.cachedBuckets.length, 1)

      // Direct chats dir & direct session file work
      const directChats = await geminiCliAdapter.scan({
        machineId: 'm1',
        platform: process.platform,
        sources: [mkSource('gemini', chatsDir)],
        cache: {}
      })
      assert.equal(directChats.records.length, 1)
      assert.equal(directChats.records[0]!.projectName, 'gemini-demo')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('path discovery, pricing resolution, Orca fallback aliases, and worker sources.setEnabled work for all new harnesses', async () => {
    // 1. Path discovery on Windows + WSL + env overrides
    const existing = new Set([
      'C:\\Users\\alice\\.grok\\sessions',
      'C:\\Users\\alice\\.local\\share\\opencode',
      'C:\\Users\\alice\\.zcode\\cli\\db',
      'C:\\Users\\alice\\AppData\\Local\\hermes',
      'C:\\Users\\alice\\.hermes',
      'C:\\Users\\alice\\.minimax',
      'C:\\Users\\alice\\.local\\share\\mimocode',
      'C:\\Users\\alice\\.gemini\\tmp',
      '\\\\wsl.localhost\\Ubuntu',
      '\\\\wsl.localhost\\Ubuntu\\home',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.grok\\sessions',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.local\\share\\opencode',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.zcode\\cli\\db',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.hermes',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.minimax',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.local\\share\\mimocode',
      '\\\\wsl.localhost\\Ubuntu\\home\\alice\\.gemini\\tmp'
    ])
    const foundWin = discoverLocalPaths({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: {
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local'
      },
      enableWsl: true,
      existsSync: (p) => existing.has(p),
      isDirectory: (p) => existing.has(p),
      readdirSync: (p) => (p === '\\\\wsl.localhost\\Ubuntu\\home' ? ['alice'] : []),
      listWslDistros: () => ['Ubuntu']
    })

    for (const provider of ['grok', 'opencode', 'zcode', 'hermes', 'minimax', 'mimocode', 'gemini'] as const) {
      assert.ok(
        foundWin.some((d) => d.provider === provider && d.env === 'native' && d.exists),
        `Expected native Windows path for ${provider}`
      )
      assert.ok(
        foundWin.some((d) => d.provider === provider && d.env === 'wsl:Ubuntu' && d.exists),
        `Expected WSL path for ${provider}`
      )
    }
    // Windows Hermes discovers both %LOCALAPPDATA%\hermes and secondary ~/.hermes when it exists
    assert.equal(
      foundWin.filter((d) => d.provider === 'hermes' && d.env === 'native').length,
      2
    )

    // 2. Pricing entries & family fallbacks
    const pricing = cloneDefaultPricing()
    assert.equal(resolveModelPricing('grok-4.7', pricing).inputPer1M, 2.0)
    assert.equal(resolveModelPricing('grok-4.7', pricing).outputPer1M, 6.0)
    assert.equal(resolveModelPricing('grok-future', pricing).inputPer1M, pricing['grok-4']!.inputPer1M)
    assert.equal(resolveModelPricing('glm-5-plus', pricing).inputPer1M, pricing['glm-5']!.inputPer1M)
    assert.equal(resolveModelPricing('glm-6', pricing).inputPer1M, pricing['glm-5']!.inputPer1M)
    assert.equal(resolveModelPricing('minimax-m2.7', pricing).cacheWritePer1M, 0.375)
    assert.equal(resolveModelPricing('deepseek-v4', pricing).outputPer1M, 2.19)
    assert.equal(resolveModelPricing('deepseek-chat', pricing).inputPer1M, pricing['deepseek-v3']!.inputPer1M)
    assert.equal(resolveModelPricing('mimo-v2-pro', pricing).outputPer1M, 0.8)
    assert.ok(
      estimateCostUsd(
        'grok-4.7',
        { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000_000, reasoningTokens: 0 },
        pricing
      ) === 8.0
    )

    // 3. Orca fallback skips all new local provider aliases even when disabled
    const enrichment: OrcaEnrichmentData = {
      workspacesById: new Map(),
      workspacesByPath: new Map(),
      sessionsById: new Map(),
      sessions: ['opencode', 'grok-build', 'cursor', 'glm', 'hermes', 'minimax', 'mimocode', 'gemini-cli', 'muse'].map(
        (agent, i) => ({
          sessionId: `s-${i}`,
          agent,
          workspaceId: null,
          hostId: 'local',
          branch: null,
          createdAt: 1797760000000,
          updatedAt: 1797760005000,
          messageCount: 1,
          totalTokens: 5000,
          running: false
        })
      ),
      warnings: []
    }
    const fallback = buildOrcaFallbackBuckets({
      enrichment,
      coveredSessionIds: new Set(),
      enabledLocalProviders: new Set(),
      machineId: 'm1',
      platform: 'linux'
    })
    assert.equal(fallback.buckets.length, 1)
    assert.equal(fallback.buckets[0]!.model, 'muse (Orca summary)')

    // 4. Worker sources.setEnabled toggles both legacy boolean settings and disabledProvidersJson
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-toggle-home-'))
    const envKeys = ['HOME', 'USERPROFILE', 'GROK_HOME', 'CODEX_HOME'] as const
    const prevEnv: Record<string, string | undefined> = {}
    for (const k of envKeys) prevEnv[k] = process.env[k]
    process.env.HOME = tmpHome
    process.env.USERPROFILE = tmpHome
    process.env.GROK_HOME = path.join(tmpHome, '.grok')
    process.env.CODEX_HOME = path.join(tmpHome, '.codex')

    const allNewDisabled = LOCAL_PROVIDER_IDS.filter(
      (p) => p !== 'antigravity' && p !== 'codex' && p !== 'kimi' && p !== 'claude'
    )
    const host = mockHost({
      settings: {
        machineAlias: 'Toggle Rig',
        enableAntigravity: false,
        enableCodex: false,
        enableKimi: false,
        enableClaude: false,
        disabledProvidersJson: JSON.stringify(allNewDisabled),
        enableWslScan: false,
        showCostEstimates: false,
        showCostInStatusBar: false,
        refreshIntervalSec: 300,
        customPathsJson: '[]',
        peerServerEnabled: false,
        peerServerHost: '127.0.0.1',
        peerServerPort: 17831,
        remotePeersJson: '[]'
      },
      results: {
        'project.list': { projects: [], truncated: false },
        'workspace.list': { workspaces: [], truncated: false },
        'agent.listSessions': { sessions: [], truncated: false }
      }
    })

    const worker = await mountWorker(workerMain, { host })
    try {
      const snap1 = await worker.request('usage.getDashboard', { range: 'today' })
      assertStrictJson(snap1, 'newAdapters.initialSnap')
      assert.equal(snap1.sources.length, LOCAL_PROVIDER_IDS.length + 1)

      // Enable a registry provider (grok) -> removed from disabledProvidersJson
      await worker.request('sources.setEnabled', { provider: 'grok', enabled: true })
      const snap2 = await worker.request('usage.getDashboard', { range: 'today' })
      assert.equal(snap2.settings.disabledProviders.includes('grok'), false)
      assert.equal(snap2.sources.find((s) => s.provider === 'grok')?.enabled, true)

      // Disable it again -> added back to disabledProvidersJson
      await worker.request('sources.setEnabled', { provider: 'grok', enabled: false })
      const snap3 = await worker.request('usage.getDashboard', { range: 'today' })
      assert.equal(snap3.settings.disabledProviders.includes('grok'), true)
      assert.equal(snap3.sources.find((s) => s.provider === 'grok')?.enabled, false)

      // Legacy provider still writes its boolean setting key
      await worker.request('sources.setEnabled', { provider: 'codex', enabled: true })
      assert.equal(host.data().settings.enableCodex, true)
      await worker.request('sources.setEnabled', { provider: 'codex', enabled: false })
      assert.equal(host.data().settings.enableCodex, false)

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      for (const k of envKeys) {
        if (prevEnv[k] === undefined) delete process.env[k]
        else process.env[k] = prevEnv[k]
      }
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})
