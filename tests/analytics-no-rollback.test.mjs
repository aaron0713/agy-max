import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveCompanionCliDir, usageDashboard } from '../lib/analytics.mjs';
import { readDatabase } from '../lib/database.mjs';

const varint = value => { const a = []; let n = BigInt(value); do { let b = Number(n & 127n); n >>= 7n; if (n) b |= 128; a.push(b); } while (n); return Buffer.from(a); };
const integer = (n, value) => Buffer.concat([varint(n * 8), varint(value)]);
const bytes = (n, value) => { const b = Buffer.from(value); return Buffer.concat([varint(n * 8 + 2), varint(b.length), b]); };
const makeGen = (reqId, modelName, outTokens) => Buffer.concat([
  bytes(1, Buffer.concat([
    bytes(4, Buffer.concat([integer(2, 100), integer(3, outTokens)])),
    bytes(19, modelName),
    bytes(20, Buffer.concat([bytes(1, 'request_id'), bytes(2, reqId)]))
  ])),
  integer(2, 1)
]);

function writeConvDb(convDir, id, reqId, tsSec) {
  const dbPath = join(convDir, `${id}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY,metadata BLOB);');
  db.prepare('INSERT OR REPLACE INTO gen_metadata VALUES (?,?)').run(0, makeGen(reqId, 'Gemini 4 Neon', 120));
  db.prepare('INSERT OR REPLACE INTO steps VALUES (?,?)').run(1, bytes(1, integer(1, tsSec)));
  db.close();
  return dbPath;
}

const makeUsageGen = (reqId, thinkingTokens, retryErrors) => Buffer.concat([
  bytes(1, Buffer.concat([
    bytes(4, Buffer.concat([integer(2, 100), integer(3, 120), integer(9, thinkingTokens), integer(10, 120 - thinkingTokens)])),
    bytes(19, 'Gemini 4 Neon'),
    bytes(20, Buffer.concat([bytes(1, 'request_id'), bytes(2, reqId)])),
    bytes(17, Buffer.concat(retryErrors.map(error => bytes(3, error))))
  ])),
  integer(2, 1)
]);

function writeUsageDb(convDir, id, reqId, thinkingTokens, retryErrors) {
  const db = new DatabaseSync(join(convDir, `${id}.db`));
  db.exec('CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY,metadata BLOB);');
  db.prepare('INSERT OR REPLACE INTO gen_metadata VALUES (?,?)').run(0, makeUsageGen(reqId, thinkingTokens, retryErrors));
  db.prepare('INSERT OR REPLACE INTO steps VALUES (?,?)').run(1, bytes(1, integer(1, 1735689600)));
  db.close();
  return join(convDir, `${id}.db`);
}

test('usageDashboard keeps the last good events when a .db is unreadable or the folder read fails transiently', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-no-rollback-'));
  const convDir = join(root, 'conversations');
  mkdirSync(convDir, { recursive: true });
  try {
    const paths = [0, 1, 2].map(i => writeConvDb(convDir, `conv-${i}`, `req-${i}`, 1735689600 + i * 10));
    assert.equal(usageDashboard(root, { force: true }).totalRequests, 3);

    // A half-written / locked database must not make its requests vanish from this scan
    writeFileSync(paths[1], 'not a sqlite database');
    const future = new Date(Date.now() + 5000);
    utimesSync(paths[1], future, future);
    const corrupt = usageDashboard(root, { force: true });
    assert.equal(corrupt.totalRequests, 3);
    assert.ok(corrupt.requests.some(r => r.id === 'req-1'));

    // Deleting a .db still prunes its events (unchanged contract)
    unlinkSync(paths[2]);
    assert.equal(usageDashboard(root, { force: true }).totalRequests, 2);

    // Transient folder failure (ENOTDIR here) reuses the last good scan instead of zeroing
    const parked = join(root, 'conversations.parked');
    renameSync(convDir, parked);
    writeFileSync(convDir, '');
    assert.equal(usageDashboard(root, { force: true }).totalRequests, 2);

    // A genuinely missing folder (ENOENT) reports the truth
    unlinkSync(convDir);
    assert.equal(usageDashboard(root, { force: true }).totalRequests, 0);
    renameSync(parked, convDir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('usageDashboard(force: true) skips aged cold databases with 0-byte .db-wal while refreshing non-empty .db-wal (#124)', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cold-wal-'));
  const convDir = join(root, 'conversations');
  mkdirSync(convDir, { recursive: true });
  try {
    const coldDb = writeConvDb(convDir, 'conv-cold', 'req-cold', 1735689600);
    const liveDb = writeConvDb(convDir, 'conv-live', 'req-live', 1735689610);
    writeFileSync(`${coldDb}-wal`, '');
    writeFileSync(`${liveDb}-wal`, 'non-empty-wal-frame');
    const twoDaysAgo = new Date(Date.now() - 48 * 3600_000);
    for (const p of [coldDb, `${coldDb}-wal`, liveDb, `${liveDb}-wal`]) {
      utimesSync(p, twoDaysAgo, twoDaysAgo);
    }

    // Seed dirCache and database.mjs cache with the aged stamps
    assert.equal(usageDashboard(root, { force: true }).totalRequests, 2);
    const coldCachedBefore = readDatabase(root, 'conv-cold');
    const liveCachedBefore = readDatabase(root, 'conv-live');
    assert.ok(coldCachedBefore && liveCachedBefore);

    // Forced scan skips re-opening cold 0-byte .db-wal DB, but re-reads non-empty .db-wal DB
    assert.equal(usageDashboard(root, { force: true }).totalRequests, 2);
    assert.equal(readDatabase(root, 'conv-cold'), coldCachedBefore, 'aged 0-byte .db-wal must not trigger forced SQLite re-read');
    assert.notEqual(readDatabase(root, 'conv-live'), liveCachedBefore, 'non-empty .db-wal must still force SQLite re-read');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('usageDashboard merges sibling antigravity-cli conversations, deduplicates by request id, and preserves CLI cache on transient errors', () => {
  const geminiRoot = mkdtempSync(join(tmpdir(), 'agy-cli-merge-'));
  const desktopDir = join(geminiRoot, 'antigravity');
  const cliDir = join(geminiRoot, 'antigravity-cli');
  const cacheDir = join(geminiRoot, 'cache');
  const desktopConvDir = join(desktopDir, 'conversations');
  const cliConvDir = join(cliDir, 'conversations');
  mkdirSync(desktopConvDir, { recursive: true });
  mkdirSync(cliConvDir, { recursive: true });
  try {
    assert.equal(resolveCompanionCliDir(desktopDir), cliDir);
    assert.equal(resolveCompanionCliDir(cliDir), '');

    writeConvDb(desktopConvDir, 'desk-1', 'req-desk-1', 1735689600);
    writeConvDb(cliConvDir, 'cli-1', 'req-cli-1', 1735689620);
    // Duplicate request ID across desktop & CLI must only be counted once
    writeConvDb(cliConvDir, 'cli-dup', 'req-desk-1', 1735689600);

    const merged = usageDashboard(desktopDir, { force: true, cacheDir });
    assert.equal(merged.totalRequests, 2);
    assert.deepEqual(merged.requests.map(r => r.id), ['req-cli-1', 'req-desk-1']);
    assert.ok(existsSync(join(cacheDir, 'usage-events-index-v2.json.gz')));
    assert.ok(existsSync(join(cacheDir, 'usage-events-index-v2-cli.json.gz')));
    assert.equal(existsSync(join(cliDir, 'plugin_data')), false);

    // Explicit opt-out returns desktop-only requests without polluting merged cache
    const desktopOnly = usageDashboard(desktopDir, { force: true, cacheDir, includeCli: false });
    assert.equal(desktopOnly.totalRequests, 1);
    assert.deepEqual(desktopOnly.requests.map(r => r.id), ['req-desk-1']);

    // Environment variable opt-out works when includeCli option is omitted
    const prevEnv = process.env.AGY_MAX_INCLUDE_CLI;
    process.env.AGY_MAX_INCLUDE_CLI = '0';
    try {
      const envOptOut = usageDashboard(desktopDir, { force: true, cacheDir });
      assert.equal(envOptOut.totalRequests, 1);
    } finally {
      if (prevEnv === undefined) delete process.env.AGY_MAX_INCLUDE_CLI;
      else process.env.AGY_MAX_INCLUDE_CLI = prevEnv;
    }

    // Transient CLI folder failure must keep last good CLI events and not degrade desktop dashboard
    const parkedCli = join(cliDir, 'conversations.parked');
    renameSync(cliConvDir, parkedCli);
    writeFileSync(cliConvDir, '');
    const duringCliError = usageDashboard(desktopDir, { force: true, cacheDir });
    assert.equal(Boolean(duringCliError._degraded), false);
    assert.equal(duringCliError.totalRequests, 2);

    // Restoring CLI dir and adding a new CLI DB updates dataStamp and totalRequests
    unlinkSync(cliConvDir);
    renameSync(parkedCli, cliConvDir);
    writeConvDb(cliConvDir, 'cli-2', 'req-cli-2', 1735689650);
    const updated = usageDashboard(desktopDir, { force: true, cacheDir });
    assert.equal(updated.totalRequests, 3);
    assert.notEqual(updated.dataStamp, merged.dataStamp);

    // Scanning antigravity-cli directly must not double-scan or loop back into antigravity
    const cliDirect = usageDashboard(cliDir, { force: true });
    assert.equal(cliDirect.totalRequests, 3);
    assert.ok(cliDirect.requests.some(r => r.id === 'req-cli-2'));
  } finally {
    rmSync(geminiRoot, { recursive: true, force: true });
  }
});

test('usageDashboard(force) refreshes thinking tokens and retry details that changed inside the same request', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-usage-refresh-'));
  const convDir = join(root, 'conversations');
  mkdirSync(convDir, { recursive: true });
  try {
    const dbPath = writeUsageDb(convDir, 'sample', 'req-sample', 10, ['retry-one']);
    const before = usageDashboard(root, { force: true });
    assert.equal(before.requests[0].thinkingTokens, 10);
    assert.deepEqual(before.requests[0].retryErrors, ['retry-one']);

    // Same request id and token totals, but thinking tokens and retry details changed.
    writeUsageDb(convDir, 'sample', 'req-sample', 40, ['retry-two']);
    const after = usageDashboard(root, { force: true });
    assert.equal(after.requests[0].thinkingTokens, 40);
    assert.deepEqual(after.requests[0].retryErrors, ['retry-two']);
    assert.equal(after.totalErrors, 1);
    assert.notEqual(after.dataStamp, before.dataStamp);
    assert.ok(dbPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('usageDashboard keeps request rows without a provider id distinct across conversations, desktop and CLI', () => {
  const geminiRoot = mkdtempSync(join(tmpdir(), 'agy-usage-noid-'));
  const desktopDir = join(geminiRoot, 'antigravity');
  const cliDir = join(geminiRoot, 'antigravity-cli');
  const desktopConv = join(desktopDir, 'conversations');
  const cliConv = join(cliDir, 'conversations');
  mkdirSync(desktopConv, { recursive: true });
  mkdirSync(cliConv, { recursive: true });
  try {
    writeUsageDb(desktopConv, 'noid-1', '', 4, []);
    writeUsageDb(desktopConv, 'noid-2', '', 6, []);
    writeUsageDb(cliConv, 'cli-noid', '', 8, []);

    const merged = usageDashboard(desktopDir, { force: true });
    assert.equal(merged.totalRequests, 3);
    assert.deepEqual(new Set(merged.requests.map(r => r.conversationId)), new Set(['noid-1', 'noid-2', 'cli-noid']));
    assert.equal(new Set(merged.requests.map(r => r.id)).size, 3);
    writeUsageDb(cliConv, 'noid-1', '', 4, []);
    const sameName = usageDashboard(desktopDir, { force: true });
    assert.equal(sameName.totalRequests, 4);
    assert.equal(new Set(sameName.requests.map(r => r.id)).size, 4);
    // A real request id is still the dedupe key across desktop and CLI.
    writeUsageDb(cliConv, 'cli-dup', 'shared-req', 2, []);
    writeUsageDb(desktopConv, 'desk-dup', 'shared-req', 2, []);
    const deduped = usageDashboard(desktopDir, { force: true });
    assert.equal(deduped.totalRequests, 5);
    assert.equal(deduped.requests.filter(r => r.id === 'shared-req').length, 1);
  } finally {
    rmSync(geminiRoot, { recursive: true, force: true });
  }
});

test('a v2 cache written before scoped request IDs is rebuilt even for cold files',async t=>{
  const { gzipSync,gunzipSync }=await import('node:zlib');
  const { readFileSync }=await import('node:fs');
  const { databaseStamp }=await import('../lib/database.mjs');
  const root=mkdtempSync(join(tmpdir(),'agy-cache-scope-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const conv=join(root,'conversations'),cacheDir=join(root,'cache');
  mkdirSync(conv);mkdirSync(cacheDir);
  const entries={};
  for(const id of ['one','two']){
    const path=writeUsageDb(conv,id,'',10,[]);
    const past=new Date(Date.now()-2*86400000);
    utimesSync(path,past,past);
    entries[id+'.db']={stamp:databaseStamp(path),events:[{id:'old-shared-id',retryErrors:[]}]};
  }
  const cache=join(cacheDir,'usage-events-index-v2.json.gz');
  writeFileSync(cache,gzipSync(JSON.stringify({version:2,entries})));
  const result=usageDashboard(root,{cacheDir});
  assert.equal(result.totalRequests,2);
  assert.ok(result.requests.every(r=>r.id!=='old-shared-id'));
  assert.equal(JSON.parse(gunzipSync(readFileSync(cache))).idScope,'source-conversation');
});
