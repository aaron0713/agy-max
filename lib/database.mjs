import { createRequire } from 'node:module';
import { existsSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fields, first, nested, string, milliseconds } from './protobuf.mjs';

export function readFirstTranscriptStepIndex(appDataDir, conversationId) {
  try {
    const txPath = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(txPath)) return null;
    const fd = openSync(txPath, 'r');
    try {
      // The first record can be large (a long first message), so read until its newline, not a fixed block.
      const buf = Buffer.alloc(64 * 1024);
      const chunks = [];
      for (let pos = 0; ;) {
        const n = readSync(fd, buf, 0, buf.length, pos);
        if (n <= 0) break;
        const newline = buf.subarray(0, n).indexOf(10);
        chunks.push(Buffer.from(buf.subarray(0, newline >= 0 ? newline : n)));
        if (newline >= 0) break;
        pos += n;
        // shortcut: a first record over 32 MiB is treated as unreadable; raise the cap if transcripts start that big.
        if (pos > 32 * 1024 * 1024) return null;
      }
      const firstLine = Buffer.concat(chunks).toString('utf8');
      if (!firstLine) return null;
      const parsed = JSON.parse(firstLine);
      return Number.isInteger(parsed?.step_index) && parsed.step_index >= 0 ? parsed.step_index : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

let DatabaseSync;
try {
  ({ DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
    || (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')
      ? createRequire(import.meta.url)('node:sqlite')
      : (typeof require === 'function' ? require('node:sqlite') : {})));
} catch { /* Older Node uses transcript fallback. */ }
export const hasSqlite = typeof DatabaseSync === 'function';
const DATABASE_CACHE_LIMIT = 64;
const cache = new Map();

// Verified Antigravity model enum fallback, used when a CHECKPOINT records an enum that this
// database's gen_metadata rows do not name (ported from agy-powertools v2.17.2 #161, MIT).
const KNOWN_MODEL_ENUMS = new Map([
  [342, 'GPT-OSS 120B (Medium)'],
  [1016, 'Gemini 3.1 Pro (High)'],
  [1026, 'Claude Opus 4.6 (Thinking)'],
  [1035, 'Claude Sonnet 4.6 (Thinking)'],
  [1071, 'Gemini 3.6 Flash (High)'],
  [1132, 'Gemini 3.5 Flash (High)'],
  [1298, 'Gemini 3.7 Flash'],
  [1318, 'Gemini 3.8 Flash'],
  [1319, 'Gemini 3.8 Flash (Medium)'],
  [1320, 'Gemini 3.8 Flash'],
  [1400, 'Claude Opus 5.5 (Low)'],
  [1401, 'Claude Opus 5.5 (Medium)'],
  [1402, 'Claude Opus 5.5 (High)'],
  [1403, 'Claude Sonnet 5.5 (Low)'],
  [1404, 'Claude Sonnet 5.5 (Medium)'],
  [1405, 'Claude Sonnet 5.5 (High)'],
  [1417, 'Gemini Argon (High)'],
  [1418, 'Gemini Argon (Medium)'],
  [1419, 'Gemini Argon (Low)'],
  [1427, 'Gemini Carbon (High)'],
  [1437, 'Gemini Carbon (Medium)'],
  [1438, 'Gemini Carbon (Low)'],
  [1525, 'Gemini Hydrogen (High)'],
  [1526, 'Gemini Hydrogen (Medium)'],
  [1527, 'Gemini Hydrogen (Low)'],
  [1528, 'Gemini Hydrogen (XHigh)'],
  [1530, 'Gemini Hydrogen (High)'],
  [1532, 'Gemini Neon (High)'],
  [1533, 'Gemini Neon (Medium)'],
  [1534, 'Gemini Neon (Low)'],
  [1535, 'Gemini Neon (XHigh)'],
  [1537, 'Orchestrator (Neon)'],
  [1556, 'Gemini Helium (High)'],
  [1557, 'Gemini Helium (Medium)'],
  [1558, 'Gemini Helium (Low)'],
  [1559, 'Gemini Helium (XHigh)'],
  [1667, 'Orchestrator (Carbon)'],
  [1668, 'Orchestrator (Argon)'],
  [1669, 'Gemini Hydrogen (Orchestrator)']
]);

export const knownModelName = modelEnum => KNOWN_MODEL_ENUMS.get(modelEnum) || '';

export function databaseStamp(path) {
  // WAL may change without touching the main database.
  return [path, `${path}-wal`].map(p => {
    try {
      const s = statSync(p);
      return `${s.mtimeMs}:${s.size}:${s.ctimeMs}:${s.ino || 0}`;
    } catch {
      return '';
    }
  }).join('|');
}

// Field numbers verified against Antigravity 2.31.0's bundled descriptors.
export function decodeGeneration(bytes) {
  const generation = fields(bytes);
  const chat = nested(generation, 1); // CortexStepGeneratorMetadata.chat_model
  const plannerConfig = nested(generation, 3); // CascadePlannerConfig
  const planExecute = nested(plannerConfig, 60); // PlanExecuteConfig
  const usage = nested(chat, 4); // ChatModelMetadata.usage
  const start = nested(chat, 9);
  const context = nested(start, 10); // ChatStartMetadata.context_window_metadata
  const breakdown = nested(context, 3);
  const modelEnum = first(chat, 3, 0) || null;
  const executionModelEnum = first(planExecute, 1, 0) || null;
  return {
    executionId: string(generation, 4), error: string(generation, 5),
    stepIndices: (generation.get(2) || []).flatMap(value => {
      if (typeof value === 'number') return [value];
      const indices = []; let index = 0, shift = 0;
      for (const byte of value) { index |= (byte & 127) << shift; if (byte & 128) shift += 7; else { indices.push(index); index = 0; shift = 0; } }
      return indices;
    }),
    modelName: string(chat, 21) || string(chat, 19),
    modelEnum,
    executionModelEnum,
    role: executionModelEnum ? (modelEnum === executionModelEnum ? 'execution' : 'planner') : '',
    providerInputTokens: usage.has(2) || usage.has(4) || usage.has(5) ? first(usage, 2, 0) + first(usage, 4, 0) + first(usage, 5, 0) : null,
    inputTokens: first(usage, 2, 0), cacheWriteTokens: first(usage, 4, 0), cacheReadTokens: first(usage, 5, 0),
    outputTokens: first(usage, 3, 0),
    thinkingTokens: first(usage, 9, 0), responseTokens: first(usage, 10, 0),
    requestId: (() => { for (const bytes of chat.get(20) || []) { const entry = fields(bytes); if (string(entry, 1) === 'request_id') return string(entry, 2); } return ''; })(),
    retries: first(chat, 14, 0),
    retryErrors: (chat.get(17) || []).map(bytes=>string(fields(bytes),3)).filter(Boolean),
    ttftMs: milliseconds(first(chat, 11)), streamingMs: milliseconds(first(chat, 12)),
    context: first(context, 4, 0) > 0 ? {
      usedTokens: first(context, 1, 0), maxTokens: first(context, 4),
      categories: (breakdown.get(1) || []).map((bytes, index) => {
        const group = fields(bytes);
        const children = (group.get(5) || []).map(bytes => {
          const child = fields(bytes);
          return { label: string(child, 1), tokens: first(child, 3, 0) };
        });
        return { key: `group-${index}`, label: string(group, 1), tokens: first(group, 4, 0), children, tone: 'active' };
      })
    } : null
  };
}

// A CHECKPOINT is a compaction only when its payload carries a summary (field 30.5);
// Antigravity marks a superseded compaction with status 5 and strips its payload.
export function classifyCheckpoint(stepPayload, { status = null, hasStatus = false, hasPayload = true } = {}) {
  if (!hasPayload) return { isCompaction: !hasStatus || status === 3 || status === 5 };
  if (stepPayload && stepPayload.length) {
    try {
      const cp = nested(fields(stepPayload), 30);
      if (cp.size) return { isCompaction: Boolean(string(cp, 5)) };
    } catch { return { isCompaction: false }; }
  }
  return { isCompaction: Boolean(hasStatus && status === 5) };
}

function isSqliteLockError(error) {
  return [5, 6].includes(error?.errcode & 0xff)
    || /SQLITE_(?:BUSY|LOCKED)/.test(error?.code || '')
    || /database (?:table |schema )?is (?:busy|locked)/i.test(error?.message || '');
}

function isSqliteReadonlyWalError(error) {
  return /readonly database|unable to open database file|SQLITE_(?:READONLY|CANTOPEN)/i.test(
    `${error?.code || ''} ${error?.message || ''}`
  );
}

function checkpointedFileSig(path) {
  try {
    if (existsSync(path + '-wal') || existsSync(path + '-journal')) return null;
    const st = statSync(path, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch {
    return null;
  }
}

function openReadOnly(pathOrUri) {
  const delays = [0, 15, 35];
  for (const delay of delays) {
    if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    try {
      return new DatabaseSync(pathOrUri, { readOnly: true });
    } catch (error) {
      if (!isSqliteLockError(error) || delay === delays.at(-1)) throw error;
    }
  }
}

export function readDatabase(appDataDir, conversationId, { onUnavailable, force = false } = {}) {
  const path = join(appDataDir, 'conversations', `${conversationId}.db`);
  if (!hasSqlite || !existsSync(path)) {
    cache.delete(path);
    onUnavailable?.(hasSqlite ? 'missing' : 'sqlite-unavailable');
    return null;
  }
  const stamp = databaseStamp(path);
  const cached = cache.get(path);
  if (!force && cached?.stamp === stamp) {
    cache.delete(path);
    cache.set(path, cached);
    return cached.value;
  }
  let db;
  // Node 22.13 iterators need their prepared statements alive until the scan finishes.
  const statements = [];
  function rows(sql, ...bindings) {
    const statement = db.prepare(sql);
    statements.push(statement);
    return statement.iterate(...bindings);
  }
  function openReadyDb() {
    const initialCheckpointSig = checkpointedFileSig(path);
    let handle;
    try {
      handle = openReadOnly(path);
      handle.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000;');
      handle.prepare('PRAGMA schema_version').get();
      return { handle, immutableCheckSig: null };
    } catch (err) {
      try { handle?.close(); } catch {}
      // A checkpointed WAL database without -wal/-journal sidecars can fail on read-only
      // directories when SQLite attempts to create shared memory (-shm); retry immutable URI.
      if (!initialCheckpointSig || !isSqliteReadonlyWalError(err) || checkpointedFileSig(path) !== initialCheckpointSig) {
        throw err;
      }
      const uri = `${pathToFileURL(path).href}?mode=ro&immutable=1`;
      const roHandle = openReadOnly(uri);
      roHandle.exec('PRAGMA query_only=ON;');
      return { handle: roHandle, immutableCheckSig: initialCheckpointSig };
    }
  }
  let immutableCheckSig = null;
  try {
    ({ handle: db, immutableCheckSig } = openReadyDb());
    const generations = [];
    const enumToName = new Map(KNOWN_MODEL_ENUMS);
    const coveredSteps = new Set();
    const coveredRequestIds = new Set();
    for (const row of rows('SELECT idx, data FROM gen_metadata ORDER BY idx')) {
      try {
        const g = { index: row.idx, ...decodeGeneration(row.data) };
        generations.push(g);
        if (g.modelEnum && g.modelName) enumToName.set(g.modelEnum, g.modelName);
        for (const si of g.stepIndices || []) coveredSteps.add(si);
        if (g.requestId) coveredRequestIds.add(g.requestId);
      } catch { /* Incomplete record. */ }
    }
    const genModelsByStep = [];
    for (const g of generations) {
      const resolved = g.modelName || (g.modelEnum ? enumToName.get(g.modelEnum) || '' : '');
      if (!resolved) continue;
      const maxStep = Array.isArray(g.stepIndices) && g.stepIndices.length ? Math.max(...g.stepIndices) : -1;
      genModelsByStep.push({ step: maxStep, genIndex: g.index, modelName: resolved });
    }
    // A checkpoint's model is the latest generation that finished before it.
    const resolvePrecedingModel = stepIdx => {
      let best = null;
      for (const item of genModelsByStep) {
        if (item.step >= 0 && item.step < stepIdx && (!best || item.step > best.step || (item.step === best.step && item.genIndex > best.genIndex))) best = item;
      }
      return best?.modelName || genModelsByStep[0]?.modelName || '';
    };
    const executions = [];
    try {
      const hasExecMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='executor_metadata'").get();
      if (hasExecMeta) {
        for (const row of rows('SELECT idx, data FROM executor_metadata ORDER BY idx')) {
          try {
            const f = fields(row.data);
            executions.push({ index: row.idx, terminationReason: first(f, 1, 0), stepIndex: first(f, 3, -1) });
          } catch { /* Incomplete record. */ }
        }
      }
    } catch (error) {
      if (isSqliteLockError(error)) throw error;
    }
    // Keep checkpoint classification and payload lengths on the same read-only snapshot.
    db.exec('BEGIN');
    const times = new Map();
    const checkpointSteps = [];
    const checkpoints = [];
    const checkpointRows = [];
    const cols = db.prepare('PRAGMA table_info(steps)').all().map(col => col.name);
    const hasStepType = cols.includes('step_type');
    const hasStatus = cols.includes('status');
    const hasPayload = cols.includes('step_payload');
    const stepQuery = hasStepType ? `SELECT idx, step_type${hasStatus ? ', status' : ''}, metadata FROM steps ORDER BY idx` : 'SELECT idx, metadata FROM steps ORDER BY idx';
    for (const row of rows(stepQuery)) {
      const isCheckpoint = Boolean(hasStepType && row.step_type === 23);
      if (isCheckpoint) checkpointSteps.push(row.idx);
      let summaryTokens = 0, metaFields = null;
      try {
        const f = fields(row.metadata);
        metaFields = f;
        if (isCheckpoint) {
          const usage = f.has(9) ? nested(f, 9) : nested(nested(f, 28), 2);
          summaryTokens = first(usage, 10, 0) || first(usage, 3, 0);
        }
        times.set(row.idx, {
          createdMs: milliseconds(first(f, 1)), viewableMs: milliseconds(first(f, 6)),
          finishedMs: milliseconds(first(f, 7)), completedMs: milliseconds(first(f, 8)),
          startedMs: milliseconds(first(f, 32))
        });
      } catch { /* Incomplete record. */ }
      if (isCheckpoint) {
        checkpoints.push({ stepIndex: row.idx, summaryTokens });
        checkpointRows.push({ idx: row.idx, status: hasStatus ? row.status : null, metaFields });
      }
    }
    // CHECKPOINT LLM calls carry their token usage in metadata field 9 (mirrored in 28.2) without a
    // gen_metadata row. They are kept apart from generations so context-window math is unaffected.
    const checkpointRequests = [];
    let lastCompactionStep = -1, canMeasurePayload = hasPayload && hasStepType;
    const payloadStmt = hasPayload && checkpointRows.length ? db.prepare('SELECT step_payload FROM steps WHERE idx = ?') : null;
    for (const row of checkpointRows) {
      let stepPayload = null;
      try { stepPayload = payloadStmt?.get(row.idx)?.step_payload ?? null; } catch { canMeasurePayload = false; }
      const { isCompaction } = classifyCheckpoint(stepPayload, { status: row.status, hasStatus, hasPayload });
      if (isCompaction && (!hasStatus || row.status === 3 || row.status === 5)) lastCompactionStep = row.idx;
      const f = row.metaFields;
      if (!f || coveredSteps.has(row.idx)) continue;
      const usage9 = f.has(9) ? nested(f, 9) : null;
      const hasUsage9 = Boolean(usage9 && usage9.size && (first(usage9, 2, 0) > 0 || first(usage9, 3, 0) > 0 || first(usage9, 5, 0) > 0));
      const usage = hasUsage9 ? usage9 : nested(nested(f, 28), 2);
      if (!usage || !usage.size) continue;
      const inputTokens = first(usage, 2, 0);
      const outputTokens = first(usage, 3, 0);
      const cacheWriteTokens = first(usage, 4, 0);
      const cacheReadTokens = first(usage, 5, 0);
      if (!(inputTokens > 0 || outputTokens > 0 || cacheWriteTokens > 0 || cacheReadTokens > 0)) continue;
      const requestId = string(usage, 7) || string(usage, 11) || string(f, 35) || '';
      if (requestId && coveredRequestIds.has(requestId)) continue;
      const modelEnum = first(usage, 1, 0) || null;
      const t = times.get(row.idx) || {};
      const endMs = t.completedMs ?? t.finishedMs;
      const startMs = Number.isFinite(t.createdMs) ? t.createdMs : t.startedMs;
      checkpointRequests.push({
        stepIndex: row.idx,
        modelEnum,
        modelName: (modelEnum && enumToName.get(modelEnum)) || resolvePrecedingModel(row.idx) || (modelEnum ? `model-${modelEnum}` : ''),
        requestId,
        timestampMs: Number.isFinite(startMs) ? startMs : (Number.isFinite(endMs) ? endMs : null),
        durationMs: Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : null,
        inputTokens, cacheWriteTokens, cacheReadTokens, outputTokens,
        thinkingTokens: first(usage, 9, 0),
        responseTokens: first(usage, 10, 0),
        isCompaction
      });
    }
    let activePayloadBytes = null;
    const activePayloadStepIndices = new Set();
    if (canMeasurePayload) {
      activePayloadBytes = 0;
      const activeQuery = `SELECT idx, length(step_payload) AS payloadBytes, length(metadata) AS metadataBytes${hasStatus ? ', status' : ''} FROM steps WHERE idx > ?`;
      for (const row of rows(activeQuery, lastCompactionStep)) {
        activePayloadBytes += (row.payloadBytes ?? 0) + (row.metadataBytes ?? 0);
        if (row.payloadBytes > 0 && (!hasStatus || row.status === 3)) activePayloadStepIndices.add(row.idx);
      }
    }
    db.exec('COMMIT');
    let workspaceUri = '';
    try {
      const hasMetaBlob = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trajectory_metadata_blob'").get();
      if (hasMetaBlob) {
        const metaRow = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
        if (metaRow?.data) {
          const top = fields(metaRow.data);
          const ws = nested(top, 1);
          const candidates = [string(ws, 1), string(ws, 3), string(top, 7)];
          workspaceUri = candidates.find(u => typeof u === 'string' && u.startsWith('file://')) || '';
        }
      }
    } catch (error) {
      if (isSqliteLockError(error)) throw error;
    }
    let forkedAfterStepIndex = null;
    let hasExternalParent = false;
    try {
      const hasParentRefs = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='parent_references'").get();
      if (hasParentRefs) {
        for (const row of rows('SELECT data FROM parent_references ORDER BY idx')) {
          if (!row?.data) continue;
          const pf = fields(row.data);
          const parentCid = string(pf, 6).trim();
          if (parentCid && parentCid !== conversationId) {
            hasExternalParent = true;
            if (pf.has(2)) {
              const rawStep = first(pf, 2, -1);
              if (Number.isInteger(rawStep) && rawStep >= 0 && rawStep < 10_000_000) {
                forkedAfterStepIndex = forkedAfterStepIndex == null ? rawStep : Math.max(forkedAfterStepIndex, rawStep);
              }
            }
          }
        }
      }
    } catch (error) {
      if (isSqliteLockError(error)) throw error;
    }
    let ownMinStepIndex = forkedAfterStepIndex != null ? forkedAfterStepIndex + 1 : 0;
    if (ownMinStepIndex === 0 && hasExternalParent) {
      const firstTxIdx = readFirstTranscriptStepIndex(appDataDir, conversationId);
      if (Number.isInteger(firstTxIdx) && firstTxIdx > 0) ownMinStepIndex = firstTxIdx;
    }
    const value = { generations, executions, times, checkpointSteps, checkpoints, checkpointRequests, workspaceUri, hasExternalParent, forkedAfterStepIndex, ownMinStepIndex, activePayloadBytes, activePayloadStepIndices };
    if (immutableCheckSig && checkpointedFileSig(path) !== immutableCheckSig) {
      onUnavailable?.('concurrent-write');
      return null;
    }
    cache.delete(path);
    cache.set(path, { stamp, value });
    if (cache.size > DATABASE_CACHE_LIMIT) cache.delete(cache.keys().next().value);
    return value;
  } catch (error) {
    onUnavailable?.(isSqliteLockError(error) ? 'locked' : 'database-error');
    return null;
  }
  finally { db?.close(); statements.length = 0; }
}
