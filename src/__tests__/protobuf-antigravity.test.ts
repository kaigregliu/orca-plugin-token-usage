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

function buildGenMetadataBlob(opts: {
  modelEnum?: number
  modelName?: string
  uncachedInput?: number
  totalOutput?: number
  cacheRead?: number
  thinking?: number
  visibleOutput?: number
  extraUsageField?: { fieldNumber: number; value: number }
}): Buffer {
  const usageParts: Uint8Array[] = []
  if (opts.modelEnum !== undefined) usageParts.push(encodeProtoVarintField(1, opts.modelEnum))
  if (opts.uncachedInput !== undefined) usageParts.push(encodeProtoVarintField(2, opts.uncachedInput))
  if (opts.totalOutput !== undefined) usageParts.push(encodeProtoVarintField(3, opts.totalOutput))
  if (opts.cacheRead !== undefined) usageParts.push(encodeProtoVarintField(5, opts.cacheRead))
  if (opts.thinking !== undefined) usageParts.push(encodeProtoVarintField(9, opts.thinking))
  if (opts.visibleOutput !== undefined) usageParts.push(encodeProtoVarintField(10, opts.visibleOutput))
  if (opts.extraUsageField) {
    usageParts.push(encodeProtoVarintField(opts.extraUsageField.fieldNumber, opts.extraUsageField.value))
  }

  const f1Parts: Uint8Array[] = [encodeProtoBytesField(4, Buffer.concat(usageParts))]
  if (opts.modelName !== undefined) {
    f1Parts.push(encodeProtoBytesField(19, opts.modelName))
  }
  return Buffer.concat([encodeProtoBytesField(1, Buffer.concat(f1Parts))])
}

function buildStepMetaBlob(epochSeconds: number): Buffer {
  const tsMsg = Buffer.concat([
    encodeProtoVarintField(1, epochSeconds),
    encodeProtoVarintField(2, 500_000_000)
  ])
  return Buffer.concat([encodeProtoBytesField(1, tsMsg)])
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

  test('fileUriToLocalPath decodes Windows and POSIX file URIs', () => {
    assert.equal(fileUriToLocalPath('file:///c%3A/Users/dev/project'), 'c:/Users/dev/project')
    assert.equal(fileUriToLocalPath('file:///Users/dev/project'), '/Users/dev/project')
  })
})
