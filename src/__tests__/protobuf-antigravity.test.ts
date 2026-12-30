import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, test } from 'orca/testing'
import { antigravityAdapter, fileUriToLocalPath } from '../adapters/antigravity.ts'
import {
  decodeAntigravityGenMetadata,
  encodeProtoBytesField,
  encodeProtoVarintField
} from '../protobuf.ts'
import { withReadOnlySqlite } from '../sqlite.ts'

function buildUsageBytes(opts: {
  modelEnum?: number
  uncachedInput?: number
  totalOutput?: number
  cacheRead?: number
  requestId?: string
  thinking?: number
  visibleOutput?: number
  extraUsageField?: { fieldNumber: number; value: number }
}): Buffer {
  const usageParts: Uint8Array[] = []
  if (opts.modelEnum !== undefined) usageParts.push(encodeProtoVarintField(1, opts.modelEnum))
  if (opts.uncachedInput !== undefined) usageParts.push(encodeProtoVarintField(2, opts.uncachedInput))
  if (opts.totalOutput !== undefined) usageParts.push(encodeProtoVarintField(3, opts.totalOutput))
  if (opts.cacheRead !== undefined) usageParts.push(encodeProtoVarintField(5, opts.cacheRead))
  if (opts.requestId !== undefined) usageParts.push(encodeProtoBytesField(7, opts.requestId))
  if (opts.thinking !== undefined) usageParts.push(encodeProtoVarintField(9, opts.thinking))
  if (opts.visibleOutput !== undefined) usageParts.push(encodeProtoVarintField(10, opts.visibleOutput))
  if (opts.extraUsageField) {
    usageParts.push(encodeProtoVarintField(opts.extraUsageField.fieldNumber, opts.extraUsageField.value))
  }
  return Buffer.concat(usageParts)
}

function buildGenMetadataBlob(opts: {
  modelEnum?: number
  modelName?: string
  uncachedInput?: number
  totalOutput?: number
  cacheRead?: number
  requestId?: string
  thinking?: number
  visibleOutput?: number
  extraUsageField?: { fieldNumber: number; value: number }
}): Buffer {
  const f1Parts: Uint8Array[] = [encodeProtoBytesField(4, buildUsageBytes(opts))]
  if (opts.modelName !== undefined) {
    f1Parts.push(encodeProtoBytesField(19, opts.modelName))
  }
  return Buffer.concat([encodeProtoBytesField(1, Buffer.concat(f1Parts))])
}

function buildStepMetaBlob(epochSeconds: number, embeddedUsageBytes?: Uint8Array): Buffer {
  const tsMsg = Buffer.concat([
    encodeProtoVarintField(1, epochSeconds),
    encodeProtoVarintField(2, 500_000_000)
  ])
  const parts: Uint8Array[] = [encodeProtoBytesField(8, tsMsg)]
  if (embeddedUsageBytes) {
    parts.push(encodeProtoBytesField(9, embeddedUsageBytes))
  }
  return Buffer.concat(parts)
}

describe('Antigravity protobuf decoder & SQLite WAL adapter', () => {
  test('decodes valid gen_metadata protobuf with zero warnings', () => {
    const blob = buildGenMetadataBlob({
      modelEnum: 1532,
      modelName: 'gemini-4-neon',
      uncachedInput: 12000,
      cacheRead: 45000,
      totalOutput: 1100,
      thinking: 400,
      visibleOutput: 700
    })

    const decoded = decodeAntigravityGenMetadata(blob)
    assert.ok(decoded)
    assert.equal(decoded.modelName, 'gemini-4-neon')
    assert.equal(decoded.inputTokens, 12000)
    assert.equal(decoded.cacheReadTokens, 45000)
    assert.equal(decoded.reasoningTokens, 400)
    assert.equal(decoded.outputTokens, 700)
    assert.deepEqual(decoded.warnings, [])
  })

  test('emits structured schema warning when thinking + visible !== totalOutput or unknown field appears', () => {
    const blob = buildGenMetadataBlob({
      modelEnum: 1438,
      uncachedInput: 500,
      totalOutput: 999,
      thinking: 200,
      visibleOutput: 300,
      extraUsageField: { fieldNumber: 42, value: 77 }
    })

    const decoded = decodeAntigravityGenMetadata(blob)
    assert.ok(decoded)
    // Falls back to known modelEnum table when field 19 is absent
    assert.equal(decoded.modelName, 'gemini-4-carbon')
    assert.equal(decoded.warnings.length, 2)
    assert.ok(decoded.warnings.some((w) => w.includes('schema mismatch')))
    assert.ok(decoded.warnings.some((w) => w.includes('Unknown Antigravity usage varint field 42')))
  })

  test('reads WAL-active Antigravity SQLite DBs, conversation_summaries, subagents, and incremental cache', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-ag-test-'))
    try {
      const convDir = path.join(tmpRoot, 'conversations')
      fs.mkdirSync(convDir, { recursive: true })

      // 1. Write conversation_summaries.db with parent & subagent conversations
      const summariesDbPath = path.join(tmpRoot, 'conversation_summaries.db')
      const sumDb = new DatabaseSync(summariesDbPath)
      sumDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          last_modified_time DATETIME NOT NULL,
          workspace_uris TEXT NOT NULL,
          parent_conversation_id TEXT NOT NULL DEFAULT "",
          source TEXT NOT NULL DEFAULT ""
        )
      `)
      const insertSum = sumDb.prepare(
        'INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)'
      )
      insertSum.run(
        'conv-main-1',
        '2026-12-20 10:00:00.123456+00:00',
        '["file:///c%3A/Users/dev/repos/my-app"]',
        '',
        'orca'
      )
      insertSum.run(
        'conv-sub-1',
        '2026-12-20 10:05:00.000000+00:00',
        '["file:///c%3A/Users/dev/repos/my-app"]',
        'conv-main-1',
        'orca'
      )
      sumDb.close()

      // 2. Write main conversation DB in WAL mode while keeping a writer handle OPEN so -wal is live!
      const mainDbPath = path.join(convDir, 'conv-main-1.db')
      const mainDb = new DatabaseSync(mainDbPath)
      mainDb.exec('PRAGMA journal_mode = WAL;')
      mainDb.exec('PRAGMA wal_autocheckpoint = 0;')
      mainDb.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);')
      mainDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      const insertGen = mainDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)')
      const insertStep = mainDb.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)')

      const b0 = buildGenMetadataBlob({
        modelName: 'gemini-4-neon',
        uncachedInput: 1000,
        cacheRead: 4000,
        totalOutput: 500,
        thinking: 200,
        visibleOutput: 300
      })
      const b1 = buildGenMetadataBlob({
        modelName: 'gemini-4-neon',
        uncachedInput: 2000,
        cacheRead: 8000,
        totalOutput: 600,
        thinking: 100,
        visibleOutput: 500
      })
      insertGen.run(0, b0, b0.length)
      insertGen.run(1, b1, b1.length)
      insertStep.run(0, buildStepMetaBlob(1_797_760_800)) // 2026-12-20

      // 3. Write subagent conversation DB
      const subDbPath = path.join(convDir, 'conv-sub-1.db')
      const subDb = new DatabaseSync(subDbPath)
      subDb.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
      const subBlob = buildGenMetadataBlob({
        modelName: 'gemini-4-hydrogen',
        uncachedInput: 300,
        cacheRead: 700,
        totalOutput: 250,
        thinking: 50,
        visibleOutput: 200
      })
      subDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, subBlob)
      subDb.close()

      try {
        // Scan while mainDb WAL is live & uncheckpointed
        const scan1 = await antigravityAdapter.scan({
          machineId: 'win-test',
          platform: 'win32',
          sources: [
            {
              id: 'ag:native:0',
              provider: 'antigravity',
              path: tmpRoot,
              label: 'Orca Antigravity',
              origin: 'orca',
              env: 'native',
              custom: false,
              exists: true
            }
          ],
          cache: {}
        })

        assert.equal(scan1.fileCount, 2)
        assert.equal(scan1.sessionCount, 2)
        assert.equal(scan1.records.length, 3)

        const mainRecords = scan1.records.filter((r) => r.sessionId === 'conv-main-1')
        assert.equal(mainRecords.length, 2)
        assert.equal(mainRecords[0]!.origin, 'orca')
        assert.equal(mainRecords[0]!.projectName, 'my-app')
        assert.equal(mainRecords[0]!.parentSessionId, undefined)
        assert.equal(mainRecords[0]!.dedupKey, 'antigravity:conv-main-1:0')
        assert.equal(mainRecords[1]!.dedupKey, 'antigravity:conv-main-1:1')

        const subRecords = scan1.records.filter((r) => r.sessionId === 'conv-sub-1')
        assert.equal(subRecords.length, 1)
        assert.equal(subRecords[0]!.parentSessionId, 'conv-main-1')
        assert.equal(subRecords[0]!.model, 'gemini-4-hydrogen')

        // Incremental rescan with populated cache should hit cache and produce zero fresh re-parses
        const scan2 = await antigravityAdapter.scan({
          machineId: 'win-test',
          platform: 'win32',
          sources: [
            {
              id: 'ag:native:0',
              provider: 'antigravity',
              path: tmpRoot,
              label: 'Orca Antigravity',
              origin: 'orca',
              env: 'native',
              custom: false,
              exists: true
            }
          ],
          cache: scan1.updatedCacheEntries
        })
        assert.equal(scan2.records.length, 0)
        assert.ok(scan2.cachedBuckets.length >= 2)
      } finally {
        mainDb.close()
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('deduplicates mirrored conversation_id across multiple Antigravity roots on both cold and warm scans', async () => {
    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-ag-a-'))
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-ag-b-'))
    try {
      for (const root of [tmpA, tmpB]) {
        const convDir = path.join(root, 'conversations')
        fs.mkdirSync(convDir, { recursive: true })
        const db = new DatabaseSync(path.join(convDir, 'shared-conv.db'))
        db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
        const blob = buildGenMetadataBlob({
          modelName: 'gemini-4-neon',
          uncachedInput: 5000,
          cacheRead: 10000,
          totalOutput: 500,
          thinking: 100,
          visibleOutput: 400
        })
        db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, blob)
        db.close()
      }

      const sources = [
        {
          id: 'ag:orca',
          provider: 'antigravity' as const,
          path: tmpA,
          label: 'Orca Antigravity',
          origin: 'orca' as const,
          env: 'native',
          custom: false,
          exists: true
        },
        {
          id: 'ag:ext',
          provider: 'antigravity' as const,
          path: tmpB,
          label: 'Antigravity IDE',
          origin: 'external' as const,
          env: 'native',
          custom: false,
          exists: true
        }
      ]

      const cold = await antigravityAdapter.scan({
        machineId: 'm1',
        platform: 'win32',
        sources,
        cache: {}
      })
      assert.equal(cold.records.length, 1)
      assert.equal(cold.records[0]!.origin, 'orca')

      const warm = await antigravityAdapter.scan({
        machineId: 'm1',
        platform: 'win32',
        sources,
        cache: cold.updatedCacheEntries
      })
      assert.equal(warm.records.length, 0)
      assert.equal(warm.cachedBuckets.length, 1)
      assert.equal(warm.cachedBuckets[0]!.inputTokens, 5000)
      assert.equal(warm.cachedBuckets[0]!.origin, 'orca')
    } finally {
      fs.rmSync(tmpA, { recursive: true, force: true })
      fs.rmSync(tmpB, { recursive: true, force: true })
    }
  })

  test('maps empirically observed model enums when field 19 modelName is absent', () => {
    const cases: [number, string][] = [
      [1556, 'gemini-4-helium'],
      [1557, 'gemini-4-helium'],
      [1533, 'gemini-4-neon'],
      [1427, 'gemini-4-carbon'],
      [1401, 'claude-opus-5-5-medium']
    ]
    for (const [enumId, expected] of cases) {
      const blob = buildGenMetadataBlob({ modelEnum: enumId, uncachedInput: 100, totalOutput: 50 })
      const decoded = decodeAntigravityGenMetadata(blob)
      assert.ok(decoded)
      assert.equal(decoded.modelName, expected)
    }
  })

  test('matches exact per-turn timestamps via steps.metadata field 9 request IDs across multi-day conversations', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-ag-f9-'))
    try {
      const convDir = path.join(tmpRoot, 'conversations')
      fs.mkdirSync(convDir, { recursive: true })
      const dbPath = path.join(convDir, 'multiday-conv.db')
      const db = new DatabaseSync(dbPath)
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')

      const day1Sec = 1_797_724_800 // 2026-12-20T00:00:00Z
      const day3Sec = 1_797_897_600 // 2026-12-22T00:00:00Z

      const u0 = buildUsageBytes({ modelEnum: 1532, uncachedInput: 100, totalOutput: 50, requestId: 'req-day1' })
      const u1 = buildUsageBytes({ modelEnum: 1532, uncachedInput: 200, totalOutput: 80, requestId: 'req-day3' })

      const g0 = Buffer.concat([encodeProtoBytesField(1, Buffer.concat([encodeProtoBytesField(4, u0), encodeProtoBytesField(19, 'gemini-4-neon')]))])
      const g1 = Buffer.concat([encodeProtoBytesField(1, Buffer.concat([encodeProtoBytesField(4, u1), encodeProtoBytesField(19, 'gemini-4-neon')]))])

      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, g0)
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, g1)

      // Many non-LLM steps on day 1 before step 10 on day 3 — linear interpolation would misplace g1 onto day 1
      for (let i = 0; i < 8; i++) {
        db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(
          i,
          buildStepMetaBlob(day1Sec + i * 10, i === 1 ? u0 : undefined)
        )
      }
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(
        9,
        buildStepMetaBlob(day3Sec, u1)
      )
      db.close()

      const res = await antigravityAdapter.scan({
        machineId: 'm1',
        platform: 'win32',
        sources: [
          {
            id: 'ag:0',
            provider: 'antigravity',
            path: tmpRoot,
            label: 'AG',
            origin: 'orca',
            env: 'native',
            custom: false,
            exists: true
          }
        ],
        cache: {}
      })

      assert.equal(res.records.length, 2)
      assert.equal(new Date(res.records[0]!.timestampMs).toISOString().slice(0, 10), '2026-12-20')
      assert.equal(new Date(res.records[1]!.timestampMs).toISOString().slice(0, 10), '2026-12-22')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('invalidates Antigravity file cache when conversation_summaries.db changes', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-ag-sum-'))
    try {
      const convDir = path.join(tmpRoot, 'conversations')
      fs.mkdirSync(convDir, { recursive: true })
      const dbPath = path.join(convDir, 'conv-cache-test.db')
      const db = new DatabaseSync(dbPath)
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
        0,
        buildGenMetadataBlob({ modelName: 'gemini-4-neon', uncachedInput: 500, totalOutput: 100 })
      )
      db.close()

      const sumPath = path.join(tmpRoot, 'conversation_summaries.db')
      const sumDb = new DatabaseSync(sumPath)
      sumDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          last_modified_time DATETIME NOT NULL,
          workspace_uris TEXT NOT NULL,
          parent_conversation_id TEXT NOT NULL DEFAULT "",
          source TEXT NOT NULL DEFAULT ""
        )
      `)
      sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(
        'conv-cache-test',
        '2026-12-20 10:00:00+00:00',
        '["file:///Users/dev/project-alpha"]',
        '',
        'orca'
      )
      sumDb.close()

      const src = {
        id: 'ag:0',
        provider: 'antigravity' as const,
        path: tmpRoot,
        label: 'AG',
        origin: 'orca' as const,
        env: 'native',
        custom: false,
        exists: true
      }
      const scan1 = await antigravityAdapter.scan({ machineId: 'm1', platform: 'win32', sources: [src], cache: {} })
      assert.equal(scan1.records[0]!.projectName, 'project-alpha')

      // Update conversation_summaries.db (change workspace_uri) without touching conv-cache-test.db
      const sumDb2 = new DatabaseSync(sumPath)
      sumDb2.prepare('UPDATE conversation_summaries SET workspace_uris = ? WHERE conversation_id = ?').run(
        '["file:///Users/dev/project-beta-renamed-longer"]',
        'conv-cache-test'
      )
      sumDb2.close()
      const future = new Date(Date.now() + 5000)
      fs.utimesSync(sumPath, future, future)

      const scan2 = await antigravityAdapter.scan({
        machineId: 'm1',
        platform: 'win32',
        sources: [src],
        cache: scan1.updatedCacheEntries
      })
      assert.equal(scan2.records.length, 1)
      assert.equal(scan2.records[0]!.projectName, 'project-beta-renamed-longer')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('withReadOnlySqlite invokes callback exactly once and does not retry when callback throws', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-sqlite-err-'))
    try {
      const dbPath = path.join(tmpRoot, 'test.db')
      const db = new DatabaseSync(dbPath)
      db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);')
      db.close()

      let calls = 0
      let caught: Error | null = null
      try {
        await withReadOnlySqlite(dbPath, () => {
          calls++
          throw new Error('caller-boom')
        })
      } catch (err) {
        caught = err as Error
      }
      assert.equal(calls, 1)
      assert.equal(caught?.message, 'caller-boom')
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('fileUriToLocalPath decodes Windows, POSIX, and UNC/WSL file URIs', () => {
    assert.equal(fileUriToLocalPath('file:///c%3A/Users/dev/project'), 'c:/Users/dev/project')
    assert.equal(fileUriToLocalPath('file:///Users/dev/project'), '/Users/dev/project')
    assert.equal(
      fileUriToLocalPath('file://wsl.localhost/Ubuntu/home/dev/app'),
      '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app'
    )
  })

  test('backfills unmatched steps.metadata field 9 turns without double-counting gen_metadata rows', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-ag-step-fb-'))
    try {
      const convDir = path.join(tmpRoot, 'conversations')
      fs.mkdirSync(convDir, { recursive: true })
      const dbPath = path.join(convDir, 'conv-step-fallback.db')
      const db = new DatabaseSync(dbPath)
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')

      const ts1 = 1_798_500_000
      const ts2 = 1_798_501_000
      const ts3 = 1_798_502_000

      // Turn 1: present in BOTH gen_metadata (with modelName 'gemini-4-neon' for enum 1535) and steps field 9
      const u1 = buildUsageBytes({
        modelEnum: 1535,
        uncachedInput: 1000,
        cacheRead: 5000,
        totalOutput: 400,
        thinking: 100,
        visibleOutput: 300,
        requestId: 'req-matched-1'
      })
      const g1 = Buffer.concat([
        encodeProtoBytesField(
          1,
          Buffer.concat([encodeProtoBytesField(4, u1), encodeProtoBytesField(19, 'gemini-4-neon')])
        )
      ])
      // Null/empty gen_metadata row (only modelEnum, 0 tokens -> decodes to null)
      const gEmpty = Buffer.concat([
        encodeProtoBytesField(1, encodeProtoBytesField(4, encodeProtoVarintField(1, 1535)))
      ])
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, g1)
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, gEmpty)

      // Turn 2: present ONLY in steps.metadata field 9 (missing from gen_metadata) + duplicate step with same requestId
      const u2 = buildUsageBytes({
        modelEnum: 1535,
        uncachedInput: 2000,
        cacheRead: 9000,
        totalOutput: 700,
        thinking: 200,
        visibleOutput: 500,
        requestId: 'req-step-only-2'
      })
      // Turn 3: step-only without requestId
      const u3 = buildUsageBytes({
        modelEnum: 1556,
        uncachedInput: 300,
        cacheRead: 0,
        totalOutput: 100,
        thinking: 20,
        visibleOutput: 80
      })

      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(0, buildStepMetaBlob(ts1, u1))
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, buildStepMetaBlob(ts2, u2))
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(2, buildStepMetaBlob(ts2, u2)) // duplicate reqId must be ignored
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(3, buildStepMetaBlob(ts3, u3))
      db.close()

      // Also test a DB with steps table ONLY (no gen_metadata table at all)
      const stepsOnlyPath = path.join(convDir, 'conv-steps-only.db')
      const db2 = new DatabaseSync(stepsOnlyPath)
      db2.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      db2.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(
        0,
        buildStepMetaBlob(
          ts3,
          buildUsageBytes({
            modelEnum: 1532,
            uncachedInput: 500,
            cacheRead: 1500,
            totalOutput: 250,
            thinking: 50,
            visibleOutput: 200,
            requestId: 'req-only-steps-table'
          })
        )
      )
      db2.close()

      const res = await antigravityAdapter.scan({
        machineId: 'm1',
        platform: 'win32',
        sources: [
          {
            id: 'ag:0',
            provider: 'antigravity',
            path: tmpRoot,
            label: 'AG',
            origin: 'orca',
            env: 'native',
            custom: false,
            exists: true
          }
        ],
        cache: {}
      })

      const conv1 = res.records.filter((r) => r.sessionId === 'conv-step-fallback')
      assert.equal(conv1.length, 3, 'Expected 1 gen_metadata turn + 2 unique step-only turns (zero double-count)')
      const totalInput = conv1.reduce((s, r) => s + r.inputTokens, 0)
      const totalCache = conv1.reduce((s, r) => s + r.cacheReadTokens, 0)
      const totalOutput = conv1.reduce((s, r) => s + r.outputTokens, 0)
      const totalReasoning = conv1.reduce((s, r) => s + r.reasoningTokens, 0)
      assert.equal(totalInput, 3300)
      assert.equal(totalCache, 14000)
      assert.equal(totalOutput, 880)
      assert.equal(totalReasoning, 320)

      // Step-only turn with enum 1535 inherits DB-learned modelName 'gemini-4-neon'
      const step2Rec = conv1.find((r) => r.dedupKey.endsWith(':step:1'))
      assert.ok(step2Rec)
      assert.equal(step2Rec!.model, 'gemini-4-neon')
      assert.equal(step2Rec!.timestampMs, ts2 * 1000 + 500)

      // Steps-only DB (no gen_metadata table) still decodes cleanly
      const conv2 = res.records.filter((r) => r.sessionId === 'conv-steps-only')
      assert.equal(conv2.length, 1)
      assert.equal(conv2[0]!.model, 'gemini-4-neon')
      assert.equal(conv2[0]!.inputTokens, 500)
      assert.equal(conv2[0]!.cacheReadTokens, 1500)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  test('withReadOnlySqlite reads live WAL, recently-closed WAL, idle WAL, and non-WAL DBs without creating sidecars', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tu-sqlite-wal-safe-'))
    try {
      // 1. Recently closed WAL DB -> reads cleanly and creates ZERO -wal/-shm sidecars
      const recentWalPath = path.join(tmpRoot, 'recent-wal.db')
      const w1 = new DatabaseSync(recentWalPath)
      w1.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'recent-ok\');')
      w1.close()
      assert.equal(fs.existsSync(`${recentWalPath}-wal`), false)
      assert.equal(fs.existsSync(`${recentWalPath}-shm`), false)
      const r1 = await withReadOnlySqlite(recentWalPath, (db) => db.all<{ v: string }>('SELECT v FROM t'))
      assert.equal(r1[0]?.v, 'recent-ok')
      assert.equal(fs.existsSync(`${recentWalPath}-wal`), false)
      assert.equal(fs.existsSync(`${recentWalPath}-shm`), false)

      // 2. Idle (>60s) closed WAL DB -> reads cleanly via immutable URI and creates ZERO sidecars
      const idleWalPath = path.join(tmpRoot, 'idle #1 wal.db')
      const w2 = new DatabaseSync(idleWalPath)
      w2.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'idle-ok\');')
      w2.close()
      const oldDate = new Date(Date.now() - 120_000)
      fs.utimesSync(idleWalPath, oldDate, oldDate)
      const r2 = await withReadOnlySqlite(idleWalPath, (db) => db.all<{ v: string }>('SELECT v FROM t'))
      assert.equal(r2[0]?.v, 'idle-ok')
      assert.equal(fs.existsSync(`${idleWalPath}-wal`), false)
      assert.equal(fs.existsSync(`${idleWalPath}-shm`), false)

      // 3. Live open WAL DB with uncheckpointed -wal frames -> recovers uncommitted row
      const liveWalPath = path.join(tmpRoot, 'live-wal.db')
      const w3 = new DatabaseSync(liveWalPath)
      w3.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'live-uncommitted\');')
      try {
        const r3 = await withReadOnlySqlite(liveWalPath, (db) => db.all<{ v: string }>('SELECT v FROM t'))
        assert.equal(r3[0]?.v, 'live-uncommitted')
      } finally {
        w3.close()
      }

      // 4. Non-WAL (DELETE journal) DB -> reads cleanly with zero sidecars
      const nonWalPath = path.join(tmpRoot, 'non-wal.db')
      const w4 = new DatabaseSync(nonWalPath)
      w4.exec('PRAGMA journal_mode = DELETE; CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'delete-mode-ok\');')
      w4.close()
      const r4 = await withReadOnlySqlite(nonWalPath, (db) => db.all<{ v: string }>('SELECT v FROM t'))
      assert.equal(r4[0]?.v, 'delete-mode-ok')
      assert.equal(fs.existsSync(`${nonWalPath}-wal`), false)
      assert.equal(fs.existsSync(`${nonWalPath}-shm`), false)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
