// Ported from agy-powertools 80393b9 #777 (MIT), adapted to agy-max's session-parser shapes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConversationState } from '../lib/session-parser.mjs';
import vm from 'node:vm';
import { isRemoteControlConversationId, normalizeRemoteTrajectoryPayload } from '../lib/remote-trajectory.mjs';
import { parseRemoteTrajectorySession } from '../lib/remote-trajectory.mjs';

const clientSrc = readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8');

const RC_ID = 'rc~inst123~550e8400-e29b-41d4-a716-446655440000';
const RC_SUB_ID = 'rc~inst123~660e8400-e29b-41d4-a716-446655440000';

test('isRemoteControlConversationId validates strict rc~<instance>~<nativeId> format', () => {
  assert.equal(isRemoteControlConversationId(RC_ID), true);
  assert.equal(isRemoteControlConversationId('rc~host_1~conv-99'), true);
  assert.equal(isRemoteControlConversationId('550e8400-e29b-41d4-a716-446655440000'), false);
  assert.equal(isRemoteControlConversationId('rc~~missing'), false);
  assert.equal(isRemoteControlConversationId('rc~inst~../escape'), false);
  assert.equal(isRemoteControlConversationId(''), false);
  assert.equal(isRemoteControlConversationId(null), false);
  const boundary = 'rc~host~' + 'x'.repeat(120);
  assert.equal(isRemoteControlConversationId(boundary), true);
  assert.equal(isRemoteControlConversationId(boundary.replace('host', 'host1')), false);
  assert.equal(parseRemoteTrajectorySession(boundary, {steps:[]}).conversationId, boundary);
  assert.throws(() => parseRemoteTrajectorySession('rc~~missing', {}), { code: 'INVALID_CONVERSATION_ID' });
});

test('parseRemoteTrajectorySession builds complete contextWindow, speed, turns, compaction, progress, and tool calls from remote trajectory', () => {
  const t0 = 1797155654000;
  const raw = {
    conversationId: RC_ID,
    projectId: 'proj-rc',
    workspaces: [{
      folderUri: 'file:///home/dev/remote-repo',
      gitRootUri: 'file:///home/dev/remote-repo',
      repoName: 'remote-repo',
      recordedBranch: 'main'
    }],
    taskMarkdown: '- [x] Inspect telemetry\n- [/] Implement stream\n- [ ] Ship fix\n',
    taskUpdatedAtMs: t0 + 9000,
    steps: [
      { stepIndex: 0, type: 'USER_INPUT', content: 'Analyze Remote Control performance', createdMs: t0 },
      {
        stepIndex: 1,
        type: 'PLANNER_RESPONSE',
        content: 'Reading files first.',
        generatorModel: 1532,
        createdMs: t0 + 200,
        viewableMs: t0 + 1700,
        finishedMs: t0 + 3700,
        completedMs: t0 + 3700,
        toolCalls: [
          { id: 'call_1', name: 'read_file', argumentsJson: JSON.stringify({ Path: '/home/dev/remote-repo/index.js' }) },
          { id: 'call_2', name: 'update_steps', argumentsJson: JSON.stringify({ steps: [{ title: 'Inspect telemetry', status: 'done' }, { title: 'Implement stream', status: 'in_progress' }] }) }
        ]
      },
      { stepIndex: 2, type: 'GENERIC', status: 3, toolCallId: 'call_1', toolName: 'read_file', content: 'Analyzed index.js', startedMs: t0 + 3710, completedMs: t0 + 3910 },
      { stepIndex: 3, type: 'GENERIC', status: 3, toolCallId: 'call_2', toolName: 'update_steps', content: 'OK', startedMs: t0 + 3910, completedMs: t0 + 3920 },
      {
        stepIndex: 4,
        type: 'PLANNER_RESPONSE',
        content: 'All done with the analysis.',
        generatorModel: 1532,
        createdMs: t0 + 4000,
        viewableMs: t0 + 5000,
        finishedMs: t0 + 7000,
        completedMs: t0 + 7000
      }
    ],
    generatorMetadata: [
      {
        executionId: 'exec-1',
        stepIndices: [1, 2, 3],
        modelEnum: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        responseModel: 'gemini-4-neon-high',
        inputTokens: 12000,
        cacheWriteTokens: 200,
        cacheReadTokens: 8000,
        outputTokens: 400,
        thinkingTokens: 120,
        responseTokens: 280,
        apiProvider: 24,
        requestId: 'req-1',
        retries: 0,
        ttftMs: 1500,
        streamingMs: 2000,
        context: {
          usedTokens: 20000,
          maxTokens: 1000000,
          categories: [{ key: 'group-0', label: 'System', tokens: 8000, children: [{ label: 'Rules', tokens: 8000 }] }]
        }
      },
      {
        executionId: 'exec-1',
        stepIndices: [4],
        modelEnum: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        responseModel: 'gemini-4-neon-high',
        inputTokens: 2000,
        cacheReadTokens: 20400,
        outputTokens: 600,
        thinkingTokens: 100,
        responseTokens: 500,
        apiProvider: 24,
        requestId: 'req-2',
        retries: 1,
        retryErrors: ['stream idle timeout'],
        ttftMs: 1000,
        streamingMs: 2000,
        context: {
          usedTokens: 22400,
          maxTokens: 1000000,
          categories: [{ key: 'group-0', label: 'System', tokens: 8000, children: [] }]
        }
      }
    ]
  };

  const parsed = parseRemoteTrajectorySession(RC_ID, raw);
  assert.equal(parsed.conversationId, RC_ID);
  assert.equal(parsed.modelName, 'Gemini Neon (High)');
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.turns[0].status, 'complete');
  assert.equal(parsed.turns[0].toolCalls.length, 2);
  assert.equal(parsed.telemetry.requestCount, 2);
  assert.equal(parsed.telemetry.inputTokens, 14000);
  assert.equal(parsed.telemetry.cacheWriteTokens, 200);
  assert.equal(parsed.telemetry.totalTokens, 43600);
  assert.equal(parsed.telemetry.cacheReadTokens, 28400);
  assert.equal(parsed.telemetry.outputTokens, 1000);
  assert.equal(parsed.telemetry.thinkingTokens, 220);
  assert.ok(parsed.telemetry.tps > 200, `expected realistic TPS > 200, got ${parsed.telemetry.tps}`);
  assert.ok(parsed.telemetry.latestTps > 200);
  assert.equal(parsed.contextWindow.usedTokens, 22400);
  assert.equal(parsed.contextWindow.maxTokens, 1000000);
  assert.equal(parsed.contextWindow.categories[0].label, 'System');
  assert.equal(parsed.progress.tasks.length, 3);
  assert.equal(parsed.progress.completed, 1);

  const normalized = normalizeRemoteTrajectoryPayload(RC_ID, raw);
  assert.equal(normalized.workspace?.name, 'remote-repo');
  assert.equal(normalized.workspaceDetails?.recordedBranch, 'main');
});

test('normalizeRemoteTrajectoryPayload falls back cleanly when chatModel metadata is stripped (PROD_UI) and handles compaction checkpoints', () => {
  const t0 = 1797155700000;
  const raw = {
    conversationId: RC_ID,
    steps: [
      { stepIndex: 0, type: 'USER_INPUT', content: 'First prompt', createdMs: t0 },
      {
        stepIndex: 1,
        type: 'PLANNER_RESPONSE',
        content: 'First answer',
        generatorModel: 1530,
        createdMs: t0 + 100,
        viewableMs: t0 + 600,
        finishedMs: t0 + 1600,
        completedMs: t0 + 1600,
        modelUsage: {
          model: 1530,
          inputTokens: 15000,
          cacheReadTokens: 5000,
          outputTokens: 300,
          thinkingOutputTokens: 50,
          responseOutputTokens: 250,
          apiProvider: 24,
          requestId: 'msg-fallback-1'
        }
      },
      { stepIndex: 2, type: 'CHECKPOINT', status: 3, isCompaction: true, summaryTokens: 1800, createdMs: t0 + 2000, completedMs: t0 + 3000 }
    ],
    // Stripped PROD_UI generatorMetadata with no chatModel token fields
    generatorMetadata: [
      { executionId: 'e1', stepIndices: [1], modelEnum: 1530 }
    ]
  };

  const { database } = normalizeRemoteTrajectoryPayload(RC_ID, raw);
  assert.equal(database.generations.length, 1);
  assert.equal(database.generations[0].inputTokens, 15000);
  assert.equal(database.generations[0].cacheReadTokens, 5000);
  assert.equal(database.generations[0].outputTokens, 300);
  assert.equal(database.generations[0].ttftMs, 500);
  assert.equal(database.generations[0].streamingMs, 1000);
  assert.deepEqual(database.checkpointSteps, [2]);
  assert.deepEqual(database.latestCheckpoint, { stepIndex: 2, summaryTokens: 1800 });

  const parsed = parseRemoteTrajectorySession(RC_ID, raw);
  assert.equal(parsed.telemetry.outputTokens, 300);
  assert.equal(parsed.telemetry.tps, 300);
  assert.equal(parsed.contextWindow.compacted, true);
  assert.equal(parsed.contextWindow.usedTokens, 1800);
});

test('native-client ensureRemoteTrajectory and fetchRemoteTrajectory stream BigInt protobuf snapshots, debounce updates, and dispose cleanly', async () => {
  const createdStreams = [];
  const summaries = {
    [RC_ID]: {
      status: 2,
      stepCount: 2,
      lastModifiedTime: { seconds: 1797155660n },
      trajectoryMetadata: {
        projectId: 'proj-rc',
        workspaces: [{ workspaceFolderAbsoluteUri: 'file:///srv/app', branchName: 'feat/rc' }]
      }
    },
    [RC_SUB_ID]: {
      status: 1,
      stepCount: 2,
      parentConversationId: RC_ID,
      lastModifiedTime: { seconds: 1797155665n }
    }
  };
  const makeState = (cid, outTokens) => ({
    status: 2,
    trajectorySlice: {
      stepsSlice: { startIndex: 0 },
      stepsInSlice: [
        {
          type: 14,
          status: 3,
          metadata: { createdAt: { seconds: 1797155654n, nanos: 0 }, sourceTrajectoryStepInfo: { stepIndex: 0 } },
          step: { case: 'userInput', value: { userResponse: `Run on ${cid}` } }
        },
        {
          type: 15,
          status: 3,
          metadata: {
            createdAt: { seconds: 1797155655n, nanos: 0 },
            viewableAt: { seconds: 1797155656n, nanos: 0 },
            finishedGeneratingAt: { seconds: 1797155658n, nanos: 0 },
            completedAt: { seconds: 1797155658n, nanos: 0 },
            generatorModel: 1532,
            sourceTrajectoryStepInfo: { stepIndex: 1 }
          },
          step: { case: 'plannerResponse', value: { response: 'Done!', toolCalls: [] } }
        }
      ],
      generatorMetadatasInSlice: [
        {
          executionId: 'ex-1',
          stepIndices: [1],
          metadata: {
            case: 'chatModel',
            value: {
              model: 1532,
              modelDisplayName: 'Gemini Neon (High)',
              responseModel: 'gemini-4-neon-high',
              retries: 0,
              retryInfos: [],
              customMetadata: { request_id: `req-${cid}-${outTokens}` },
              usage: {
                model: 1532,
                inputTokens: 10000n,
                cacheWriteTokens: 200n,
                cacheReadTokens: 5000n,
                outputTokens: BigInt(outTokens),
                thinkingOutputTokens: 50n,
                responseOutputTokens: BigInt(outTokens - 50),
                apiProvider: 24
              },
              chatStartMetadata: {
                contextWindowMetadata: {
                  estimatedTokensUsed: 15000n,
                  maxContextTokens: 1000000n
                }
              },
              timeToFirstToken: { seconds: 1n, nanos: 0 },
              streamingDuration: { seconds: 2n, nanos: 0 }
            }
          }
        }
      ]
    }
  });

  const service = {
    forkConversation: async () => ({}),
    createAgentStateProviderForConvo(cid, opts) {
      let currentState = null;
      const listeners = new Set();
      const record = { cid, opts, disposed: false, emit(st) { currentState = st; for (const fn of listeners) fn(st); } };
      createdStreams.push(record);
      return {
        getState: () => currentState,
        onDidChange: fn => {
          listeners.add(fn);
          return { dispose: () => listeners.delete(fn) };
        },
        dispose: () => { record.disposed = true; listeners.clear(); }
      };
    }
  };
  const reduxStore = { getState: () => ({ trajectorySummaries: { summaries }, projects: { projects: {} } }), dispatch() {} };
  const rootEl = {
    '__reactFiber$rc': {
      tag: 10, type: {}, memoizedProps: { value: { store: reduxStore } },
      return: { tag: 10, type: {}, memoizedProps: { value: service }, return: null }
    }
  };
  const ctx = vm.createContext({
    location: { pathname: `/c/${RC_ID}`, search: '' },
    document: { querySelector: () => rootEl, querySelectorAll: () => [] },
    setTimeout,
    clearTimeout
  });
  vm.runInContext(clientSrc, ctx);
  const adapter = ctx.__agyNativeAdapter;
  assert.equal(adapter.isRemoteControlConversationId('rc~host~' + 'x'.repeat(120)), true);
  assert.equal(adapter.isRemoteControlConversationId('rc~host1~' + 'x'.repeat(120)), false);

  let notifyCount = 0;
  assert.equal(adapter.ensureRemoteTrajectory(RC_ID, () => { notifyCount++; }), null);
  assert.equal(createdStreams.length, 1);
  assert.equal(createdStreams[0].cid, RC_ID);
  assert.equal(createdStreams[0].opts.trajectoryVerbosity, 1);
  assert.equal(createdStreams[0].opts.initialStepsSlice.startIndex, 0);
  assert.equal(createdStreams[0].opts.initialGeneratorMetadatasSlice.startIndex, 0);

  // First emitted state publishes immediately and parses cleanly via parseRemoteTrajectorySession
  createdStreams[0].emit(makeState(RC_ID, 250));
  assert.equal(notifyCount, 1);
  const snap1 = adapter.ensureRemoteTrajectory(RC_ID);
  assert.ok(snap1?.rev > 0);
  const parsed = parseRemoteTrajectorySession(RC_ID, snap1.data);
  assert.equal(parsed.telemetry.cacheWriteTokens, 200);
  assert.equal(parsed.contextWindow.usedTokens, 15200);
  assert.equal(parsed.contextWindow.maxTokens, 1000000);
  assert.equal(parsed.telemetry.outputTokens, 250);

  // One-shot fetchRemoteTrajectory for a child rc~ subagent resolves and immediately disposes its stream
  const subPromise = adapter.fetchRemoteTrajectory(RC_SUB_ID, { timeoutMs: 1000 });
  assert.equal(createdStreams.length, 2);
  createdStreams[1].emit(makeState(RC_SUB_ID, 120));
  const subSnap = await subPromise;
  assert.equal(createdStreams[1].disposed, true);
  assert.equal(parseRemoteTrajectorySession(RC_SUB_ID, subSnap.data).telemetry.outputTokens, 120);

  // Switching away to a local UUID disposes the active remote stream
  adapter.stopRemoteTrajectory();
  assert.equal(createdStreams[0].disposed, true);

  const pending = adapter.fetchRemoteTrajectory('rc~host~pending', { timeoutMs: 10000 });
  assert.equal(createdStreams.at(-1).disposed, false);
  adapter.dispose();
  assert.equal(await pending, null);
  assert.equal(createdStreams.at(-1).disposed, true);
});

test('the public state API uses remote snapshots only for matching local-window conversations without files', async context => {
  const appDir = mkdtempSync(join(tmpdir(), 'agy-remote-state-'));
  context.after(() => rmSync(appDir, {recursive:true, force:true}));
  const bus = {runAsync: async (_event, value) => value};
  const ctx = {
    appDir, settings: {get: () => ({})},
    parseSessionData: () => ({modelName:'local'}),
    remote: {state: async () => ({modelName:'ssh'})}
  };
  const request = {conversationId:RC_ID, remoteTrajectory:{rev:1, data:{
    conversationId:RC_ID, steps:[{type:'USER_INPUT',stepIndex:0,content:'Test'}]
  }}};
  const state = (payload, host = '') => readConversationState(bus, ctx, payload, host);
  assert.equal((await state(request, 'server')).modelName, 'ssh');
  assert.equal((await state({...request, conversationId:RC_SUB_ID})).modelName, 'local');
  assert.equal((await state(request)).telemetry.stepCount, 1);
  assert.equal((await state({conversationId:RC_ID})).telemetry.stepCount, 1);
  assert.equal((await readConversationState(bus, {...ctx}, {conversationId:RC_ID}, '')).modelName, 'local');
  mkdirSync(join(appDir,'conversations'));
  writeFileSync(join(appDir,'conversations',RC_ID+'.db'),'');
  assert.equal((await state(request)).modelName, 'local');
});
