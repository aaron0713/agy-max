import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import fs, {existsSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import vm from 'node:vm';
import {once} from 'node:events';
import {createNativeDeclarationCache} from '../lib/native-cache.mjs';
import {startNativeIntegration,declaredNativeNames,detectLeakedEnvProxyConfig,ensureLoopbackNoProxyEnv,fetchBundleFromPage,isSwarmTarget,nativeSource,NATIVE_BUNDLE_CHUNK_CHARS,sanitizePollError,sanitizeCompatError} from '../lib/native-host.mjs';
import {interceptWorkbenchMainScript} from '../lib/workbench-resource.mjs';
import {createSettingsStore, DEFAULT_SETTINGS} from '../lib/settings.mjs';
import {createModuleRegistry} from '../packages/core/module-registry.mjs';
import {fakeGithub,makeSigner,pluginBundle,release} from './helpers/plugin-fixtures.mjs';

// A stand-in i18n plugin: Swarm localization only needs its window script.
// A small fixture plugin that contributes one extra (iframe) target through the generic hook.
function extraTargetFixture(dir) {
  const pluginDir = join(dir, 'extra-target-plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'module.json'), JSON.stringify({ id: 'extra-target', version: '1.0.0', coreApi: 4, serverEntry: './service.mjs' }));
  writeFileSync(join(pluginDir, 'service.mjs'), `
export function registerModule(bus) {
  bus.on('window.extraTargets', 'extra-target', (list = []) => {
    list.push({
      match: target => target?.type === 'iframe' && /^plugin:\\/\\/swarm--swarm_board-/i.test(target?.url || ''),
      attach: async (client, { settings }) => {
        let scriptId = '';
        const source = 'globalThis.__extraTarget=' + JSON.stringify(settings.language || '');
        try {
          await client.send('Page.enable');
          scriptId = (await client.send('Page.addScriptToEvaluateOnNewDocument', { source }))?.identifier || '';
        } catch {}
        await client.send('Runtime.evaluate', { expression: source });
        return {
          sync: current => client.send('Runtime.evaluate', { expression: 'globalThis.__extraTarget=' + JSON.stringify(current.language || '') }),
          dispose: async () => {
            try { if (scriptId) await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }); } catch {}
            await client.send('Runtime.evaluate', { expression: 'globalThis.__extraTarget=null' });
          }
        };
      }
    });
    return list;
  });
}
`);
  return {
    ensureInitialized() { return { installed: ['extra-target'] }; }, syncIntegrations() {}, activeIds: () => ['extra-target'], isActive: id => id === 'extra-target',
    moduleDir: id => id === 'extra-target' ? pluginDir : '', moduleManifest: () => null, listModules: () => [{ id: 'extra-target', active: true }]
  };
}

test('same window reattaches after an updater changes the origin or debug endpoint',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'agy-recovery-')),portFile=join(directory,'port');
  writeFileSync(portFile,'12345\n');
  const originalFetch=globalThis.fetch,clients=[],origins=[];
  let target={id:'same-window',type:'page',title:'Conversation - Antigravity',url:'https://127.0.0.1:5000/c/a',webSocketDebuggerUrl:'ws://127.0.0.1:12345/devtools/page/a'};
  globalThis.fetch=async()=>({json:async()=>[target]});
  let stop;
  try{
    stop=startNativeIntegration({portFile,dataDir:join(directory,'data'),parseSessionData:()=>({}),onStatus:()=>{},discover:async origin=>{origins.push(origin);return ['sampleNativeName'];},connect:async endpoint=>{
      const client={endpoint,closed:false,calls:[],onEvent(){},socket:{addEventListener(){},close(){client.closed=true;}},async send(method,params){this.calls.push({method,params});if(method==='Page.getFrameTree')return{frameTree:{frame:{id:'frame'}}};if(method==='Page.addScriptToEvaluateOnNewDocument')return{identifier:'script'};return{result:{value:false}};}};
      clients.push(client);return client;
    }});
    await stop.ready;
    assert.equal(clients.length,1);
    target={...target,url:'https://127.0.0.1:6000/c/a'};
    await stop.check();
    assert.equal(clients.length,2);assert.equal(clients[0].closed,true);
    assert.deepEqual(origins,['https://127.0.0.1:5000','https://127.0.0.1:6000']);
    target={...target,webSocketDebuggerUrl:'ws://127.0.0.1:12345/devtools/page/b'};
    await stop.check();
    assert.equal(clients.length,3);assert.equal(clients[1].closed,true);
    for(const client of clients)assert.ok(client.calls.some(c=>c.method==='Page.addScriptToEvaluateOnNewDocument'));
  }finally{await stop?.();globalThis.fetch=originalFetch;rmSync(directory,{recursive:true,force:true});}
});

test('component discovery includes lexical declarations without executing bundle text',()=>{
  const source='var Alpha=1;const Beta=2,Gamma=3;let Delta=4;globalThis.sideEffect();';
  assert.deepEqual(declaredNativeNames(source),['Alpha','Beta','Gamma','Delta']);
});

test('onMissingDebugPort triggers on missing/refused port before connection, ignores transient timeouts, and stops after debug port is ready', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-port-guard-'));
  const missingFile = join(dir, 'missing-port');
  const activeFile = join(dir, 'active-port');
  writeFileSync(activeFile, '12345\n');
  const originalFetch = globalThis.fetch;

  let stopMissing, stopTimeout, stopReady;
  try {
    let missingCalls = 0;
    stopMissing = startNativeIntegration({
      portFile: missingFile,
      dataDir: join(dir, 'data'),
      parseSessionData: () => ({}),
      onStatus: () => {},
      onMissingDebugPort: () => { missingCalls++; }
    });
    await stopMissing.ready;
    assert.equal(missingCalls, 1, 'missing DevToolsActivePort file should notify onMissingDebugPort');

    globalThis.fetch = async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    };
    let refusedCalls = 0;
    const stopRefused = startNativeIntegration({
      portFile: activeFile,
      dataDir: join(dir, 'data'),
      parseSessionData: () => ({}),
      onStatus: () => {},
      onMissingDebugPort: () => { refusedCalls++; }
    });
    try {
      await stopRefused.ready;
      assert.equal(refusedCalls, 1, 'ECONNREFUSED before first connection should notify onMissingDebugPort');
    } finally {
      await stopRefused();
    }

    let fetchMode = 'timeout';
    globalThis.fetch = async () => {
      if (fetchMode === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      if (fetchMode === 'abort') throw Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
      if (fetchMode === 'refused') throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      return { json: async () => [] };
    };
    let timeoutMissingCalls = 0;
    stopTimeout = startNativeIntegration({
      portFile: activeFile,
      dataDir: join(dir, 'data'),
      parseSessionData: () => ({}),
      onStatus: () => {},
      onMissingDebugPort: () => { timeoutMissingCalls++; }
    });
    await stopTimeout.ready;
    fetchMode = 'abort';
    await stopTimeout.check();
    assert.equal(timeoutMissingCalls, 0, 'transient timeouts before connection must not trigger onMissingDebugPort');

    let readyCalls = 0, postReadyMissingCalls = 0;
    fetchMode = 'ok';
    stopReady = startNativeIntegration({
      portFile: activeFile,
      dataDir: join(dir, 'data'),
      parseSessionData: () => ({}),
      onStatus: () => {},
      onDebugPortReady: () => { readyCalls++; },
      onMissingDebugPort: () => { postReadyMissingCalls++; }
    });
    await stopReady.ready;
    assert.equal(readyCalls, 1, 'successful /json/list poll should invoke onDebugPortReady');

    fetchMode = 'timeout';
    await stopReady.check();
    fetchMode = 'refused';
    await stopReady.check();
    assert.equal(postReadyMissingCalls, 0, 'subsequent timeout or ECONNREFUSED after debug port reached must not trigger onMissingDebugPort');
  } finally {
    await stopMissing?.();
    await stopTimeout?.();
    await stopReady?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isSwarmTarget and startNativeIntegration attach plugin-declared extra targets and dispose cleanly', async () => {
  assert.equal(isSwarmTarget({ type: 'iframe', url: 'plugin://swarm--swarm_board-123/index.html' }), true);
  assert.equal(isSwarmTarget({ type: 'page', url: 'plugin://swarm--swarm_board-123/index.html' }), false);
  assert.equal(isSwarmTarget({ type: 'iframe', url: 'https://127.0.0.1:5000/c/a' }), false);
  const dir = mkdtempSync(join(tmpdir(), 'agy-extra-target-'));
  const fixture = extraTargetFixture(dir);

  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');
  const originalFetch = globalThis.fetch;
  const swarmClientCalls = [];
  let swarmClosed = false;
  globalThis.fetch = async () => ({
    json: async () => [
      { id: 'swarm-1', type: 'iframe', title: 'Swarm', url: 'plugin://swarm--swarm_board-abc/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/swarm-1' }
    ]
  });
  let stop;
  try {
    stop = startNativeIntegration({
      portFile,
      dataDir: join(dir, 'data'),
      moduleRegistryOverride: fixture,
      parseSessionData: () => ({}),
      onStatus: () => {},
      connect: async () => ({
        onEvent() {},
        socket: { addEventListener() {}, close() { swarmClosed = true; } },
        async send(method, params) {
          swarmClientCalls.push({ method, params });
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'swarm-script-1' };
          return { result: { value: true } };
        }
      })
    });
    await stop.ready;
    await stop.check();
    assert.ok(swarmClientCalls.some(c => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('__extraTarget')));
    await stop();
    assert.equal(swarmClosed, true);
    assert.ok(swarmClientCalls.some(c => c.method === 'Runtime.evaluate' && c.params?.expression === 'globalThis.__extraTarget=null'));
    assert.ok(swarmClientCalls.some(c => c.method === 'Page.removeScriptToEvaluateOnNewDocument' && c.params?.identifier === 'swarm-script-1'));
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('native-host unpacks isolated RPC envelopes without id/method collision and replies to integer rpcId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-rpc-envelope-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');
  const originalFetch = globalThis.fetch;
  const listeners = new Set();
  const replies = [];
  const parseCalls = [];
  globalThis.fetch = async () => ({
    json: async () => [
      { id: 'win-1', type: 'page', title: 'Local - Antigravity', url: 'https://127.0.0.1:5005/c/a', webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/win-1' }
    ]
  });
  // `state` belongs to the chat-flow plugin now; this fixture plugin answers it the same way.
  const chatFlowDir = join(dir, 'chat-flow-plugin');
  fs.mkdirSync(chatFlowDir, { recursive: true });
  writeFileSync(join(chatFlowDir, 'module.json'), JSON.stringify({ id: 'chat-flow', version: '1.0.0', coreApi: 4, serverEntry: './service.mjs' }));
  writeFileSync(join(chatFlowDir, 'service.mjs'), `
export function registerModule(bus, ctx) {
  bus.registerRpc('chat-flow', 'state', request => ({
    ...ctx.parseSessionData(request.conversationId, { includeSessions: false, strict: true }),
    costUsd: 0
  }));
}
`);
  let stop;
  try {
    stop = startNativeIntegration({
      portFile,
      dataDir: join(dir, 'data'),
      moduleRegistryOverride: { ensureInitialized: () => ({ installed: ['chat-flow'] }), syncIntegrations() {}, activeIds: () => ['chat-flow'], isActive: id => id === 'chat-flow', moduleDir: id => id === 'chat-flow' ? chatFlowDir : '', moduleManifest: () => null, listModules: () => [{ id: 'chat-flow', active: true }] },
      parseSessionData: id => { parseCalls.push(id); return { conversationId: id, requests: [], turns: [] }; },
      onStatus: () => {},
      discover: async () => [],
      connect: async () => ({
        onEvent: fn => listeners.add(fn),
        socket: { addEventListener() {}, close() {} },
        async send(method, params) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
          if (method === 'Runtime.evaluate') {
            const expr = String(params?.expression || '');
            if (expr.includes('navigator.userAgent')) {
              return { result: { value: { ua: 'Mozilla/5.0 Antigravity/2.35.0', isHub: true, title: 'Local - Antigravity' } } };
            }
            if (expr === 'globalThis') {
              return { result: { objectId: `global-${params?.contextId || 0}` } };
            }
            const jsonMatch = expr.match(/globalThis\.__agyPowertoolsReceive\((\d+),JSON\.parse\(([\s\S]+)\),([\s\S]+)\)/);
            if (jsonMatch) {
              replies.push({ rpcId: Number(jsonMatch[1]), reply: JSON.parse(JSON.parse(jsonMatch[2])) });
            } else {
              const match = expr.match(/globalThis\.__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)$/);
              if (match) replies.push({ rpcId: Number(match[1]), reply: JSON.parse(match[2]) });
            }
            return { result: { value: true } };
          }
          if (method === 'Runtime.callFunctionOn') {
            const args = Array.isArray(params?.arguments) ? params.arguments.map(a => a?.value) : [];
            if (typeof args[0] === 'number' && typeof args[1] === 'string') {
              replies.push({ rpcId: args[0], reply: JSON.parse(args[1]), instanceId: args[2] });
            }
            return { result: { value: true } };
          }
          return {};
        }
      })
    });
    await stop.ready;
    const emit = async evt => { for (const fn of listeners) await fn(evt); };
    await emit({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 7, origin: 'https://127.0.0.1:5005', auxData: { isDefault: true, frameId: 'main-frame' } } }
    });

    // Isolated envelope with payload.id and payload.method must NOT overwrite integer rpcId or rpcMethod
    await emit({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyPowertoolsHost',
        executionContextId: 7,
        payload: JSON.stringify({
          id: 41,
          method: 'state',
          payload: { id: 'prof_collision', method: 'FAKE', conversationId: 'conv-isolated' }
        })
      }
    });
    assert.deepEqual(parseCalls, ['conv-isolated']);
    const r41 = replies.find(r => r.rpcId === 41);
    assert.ok(r41);
    assert.equal(r41.reply.conversationId, 'conv-isolated');

    // Domain id like thought.profiles.delete({ id: 'prof_abc' }) must still receive a response on integer rpcId (not silently dropped)
    await emit({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyPowertoolsHost',
        executionContextId: 7,
        payload: JSON.stringify({
          id: 42,
          method: 'thought.profiles.delete',
          payload: { id: 'prof_abc' }
        })
      }
    });
    const r42 = replies.find(r => r.rpcId === 42);
    assert.ok(r42);
    assert.equal(typeof r42.reply.error, 'string');

    // Backwards compatibility: flat envelope still works
    await emit({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyPowertoolsHost',
        executionContextId: 7,
        payload: JSON.stringify({ id: 43, method: 'settings.get' })
      }
    });
    const r43 = replies.find(r => r.rpcId === 43);
    assert.ok(r43);
    assert.equal(typeof r43.reply.enabled, 'boolean');
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('large dashboard RPC reply with CJK and emoji is delivered whole without chunking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-large-dashboard-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');
  const originalFetch = globalThis.fetch;
  const listeners = new Set();
  const replies = [];
  let callFunctionOnCount = 0;
  const dashDir = join(dir, 'dash-plugin');
  fs.mkdirSync(dashDir, { recursive: true });
  writeFileSync(join(dashDir, 'module.json'), JSON.stringify({ id: 'dash-fixture', version: '1.0.0', coreApi: 4, serverEntry: './service.mjs' }));
  writeFileSync(join(dashDir, 'service.mjs'), `
export function registerModule(bus) {
  bus.registerRpc('dash-fixture', 'dashboard', () => ({
    dataVersion: 7,
    requests: Array.from({ length: 45000 }, (_, i) => ({
      id: 'req-' + i,
      account: '用户' + i + '@example.com',
      title: '中文🚀'.repeat(20)
    })),
    days: { '2026-12-20': { requests: 45000 } }
  }));
}
`);
  globalThis.fetch = async () => ({
    json: async () => [
      { id: 'win-1', type: 'page', title: 'Local - Antigravity', url: 'https://127.0.0.1:5005/c/a', webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/win-1' }
    ]
  });
  let stop;
  try {
    stop = startNativeIntegration({
      portFile,
      dataDir: join(dir, 'data'),
      moduleRegistryOverride: { ensureInitialized: () => ({ installed: ['dash-fixture'] }), syncIntegrations() {}, activeIds: () => ['dash-fixture'], isActive: id => id === 'dash-fixture', moduleDir: id => id === 'dash-fixture' ? dashDir : '', moduleManifest: () => null, listModules: () => [{ id: 'dash-fixture', active: true }] },
      parseSessionData: () => ({}),
      onStatus: () => {},
      discover: async () => [],
      connect: async () => ({
        onEvent: fn => listeners.add(fn),
        socket: { addEventListener() {}, close() {} },
        async send(method, params) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
          if (method === 'Runtime.evaluate') {
            const expr = String(params?.expression || '');
            if (expr.includes('navigator.userAgent')) {
              return { result: { value: { ua: 'Mozilla/5.0 Antigravity/2.42.0', isHub: true, title: 'Local - Antigravity' } } };
            }
            if (expr === 'globalThis') return { result: { objectId: 'global-1' } };
            return { result: { value: true } };
          }
          if (method === 'Runtime.callFunctionOn') {
            callFunctionOnCount += 1;
            const args = Array.isArray(params?.arguments) ? params.arguments.map(a => a?.value) : [];
            if (typeof args[0] === 'number' && typeof args[1] === 'string') {
              replies.push({ rpcId: args[0], rawLength: args[1].length, reply: JSON.parse(args[1]) });
            }
            return { result: { value: true } };
          }
          return {};
        }
      })
    });
    await stop.ready;
    const emit = async evt => { for (const fn of listeners) await fn(evt); };
    await emit({
      method: 'Runtime.executionContextCreated',
      params: { context: { id: 7, origin: 'https://127.0.0.1:5005', auxData: { isDefault: true, frameId: 'main-frame' } } }
    });
    await emit({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyPowertoolsHost',
        executionContextId: 7,
        payload: JSON.stringify({ id: 77, method: 'dashboard', payload: { force: true } })
      }
    });
    const delivered = replies.find(r => r.rpcId === 77);
    assert.ok(delivered, 'big dashboard reply must be delivered');
    assert.ok(delivered.rawLength > 4 * 1024 * 1024, `expected >4M chars, got ${delivered.rawLength}`);
    assert.equal(delivered.reply.dataVersion, 7);
    assert.equal(delivered.reply.requests.length, 45000);
    assert.equal(delivered.reply.requests[44999].title, '中文🚀'.repeat(20));
    assert.equal(delivered.reply.requests[44999].account, '用户44999@example.com');
    assert.equal(callFunctionOnCount, 1, 'reply should be sent whole in a single CDP call');
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('module RPC replies finish before recovery can reload, and chat-flow state survives telemetry removal', { timeout: 10000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-module-rpc-'));
  const portFile = join(root, 'port');
  const settings = createSettingsStore(root);
  writeFileSync(portFile, '12345\n');
  const signer = makeSigner();
  // Stand-in plugins: chat-flow keeps a goal per conversation and reports it through the state hook.
  const chatFlow = pluginBundle(signer, 'chat-flow', '2.0.0', { 'service.mjs': `
const goals = new Map();
export async function registerModule(bus, ctx) {
  bus.registerRpc('chat-flow', 'state', async req => {
    const parsed = ctx.parseSessionData(req.conversationId, { includeSessions: false, strict: true });
    const enriched = await bus.runAsync('state.enrich', { goal: null }, { parsed, conversationId: req.conversationId, execution: req.execution, curSettings: ctx.settings.get() });
    return { ...parsed, goal: enriched?.goal ?? null, settings: ctx.settings.get(), costUsd: 0 };
  });
  bus.registerRpc('chat-flow', 'goal.save', req => { goals.set(req.conversationId, { activeAfterStepIndex: req.currentStepIndex }); return { ok: true }; });
  bus.on('state.enrich', 'chat-flow', (state, { conversationId }) => ({ ...state, goal: goals.get(conversationId) || null }));
  bus.onUnload('chat-flow', () => goals.clear());
}` });
  const others = ['telemetry', 'optics'].map(id => ({ id, version: '2.0.0', bytes: pluginBundle(signer, id, '2.0.0', {}) }));
  const { fetcher } = fakeGithub({ release: release(signer, [...others, { id: 'chat-flow', version: '2.0.0', bytes: chatFlow }]) });
  const registry = createModuleRegistry({
    home: root, pluginRoot: resolve('.'), installedPluginDir: join(root, 'plugin'), dataDir: root,
    settingsStore: settings, defaultSettings: DEFAULT_SETTINGS, syncIntegrations: false,
    pluginsUrl: 'https://github.com/test/agy-max-plugins', fetcher, trustedKeys: signer.keys
  });
  await registry.installMany(['telemetry', 'chat-flow']);
  settings.set({ multiAccount: false });
  const origin = 'https://127.0.0.1:5005';
  const target = { id: 'hub', type: 'page', title: 'Antigravity', url: `${origin}/c/test`, webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/hub' };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => [target] });
  const gate = Promise.withResolvers();
  const responding = Promise.withResolvers();
  const events = [], replies = new Map();
  let stop, emit;
  try {
    stop = startNativeIntegration({
      portFile, dataDir: root, moduleRegistryOverride: registry, discover: async () => [], onStatus() {},
      parseSessionData: conversationId => ({ conversationId, requests: [], turns: [] }),
      connect: async () => ({
        onEvent(fn) { emit = fn; }, socket: { addEventListener() {}, close() {} },
        async send(method, params) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            events.push('register renderer');
            return { identifier: 'script' };
          }
          if (method === 'Runtime.callFunctionOn') {
            const [id, payload] = params.arguments.map(arg => arg.value);
            replies.set(id, JSON.parse(payload));
            if (id === 1) { responding.resolve(); await gate.promise; }
            events.push(`reply ${id}`);
            return { result: { value: true } };
          }
          if (method !== 'Runtime.evaluate') return {};
          const expression = params.expression;
          if (expression === 'globalThis') return { result: { objectId: 'test-window' } };
          if (expression.includes('__agyInitialModulesCatalog=')) {
            events.push('evaluate renderer');
          }
          return { result: { value: true } };
        }
      })
    });
    await stop.ready;
    await emit({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, origin, auxData: { isDefault: true, frameId: 'frame' } } } });
    const rpc = (id, method, payload) => emit({ method: 'Runtime.bindingCalled', params: {
      name: '__agyPowertoolsHost', executionContextId: 7, payload: JSON.stringify({ id, method, payload })
    } });

    events.length = 0;
    const uninstall = rpc(1, 'modules.uninstall', { id: 'telemetry', purgeData: true });
    await responding.promise;
    assert.equal(replies.get(1).settings.multiAccount, false);
    await stop.check();
    assert.deepEqual(events, []);

    await rpc(2, 'modules.install', { id: 'optics' });
    assert.equal(replies.get(2).ok, true);
    assert.deepEqual(events, ['reply 2']);
    gate.resolve();
    await uninstall;
    assert.deepEqual(events, ['reply 2', 'reply 1', 'register renderer', 'evaluate renderer']);

    await rpc(3, 'goal.save', { conversationId: 'test', text: 'Run the regression tests', currentStepIndex: 10 });
    await rpc(4, 'state', { conversationId: 'test' });
    assert.equal(replies.get(4).goal.activeAfterStepIndex, 10);
    assert.equal(replies.get(4).costUsd, 0);
    await rpc(5, 'modules.uninstall', { id: 'chat-flow' });
    await rpc(6, 'state', { conversationId: 'test' });
    assert.match(replies.get(6).error, /不支持/);
  } finally {
    gate.resolve();
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test('NO_PROXY retains existing bypasses and adds both IPv6 spellings', () => {
  const env = { no_proxy: 'example.test, LOCALHOST, [::1]' };
  ensureLoopbackNoProxyEnv(env);
  assert.equal(env.NO_PROXY, 'example.test,LOCALHOST,[::1],127.0.0.1,::1');
  ensureLoopbackNoProxyEnv(env);
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.equal(env.no_proxy.split(',').length, 5);
});

test('native boot gives up after 150 retries and exposes missing bindings for another attempt', () => {
  const origin = 'https://127.0.0.1:5000';
  const callbacks = [], errors = [];
  const window = {};
  window.top = window;
  const context = vm.createContext({
    window, location: { origin }, document: { head: {}, body: {}, getElementById: () => null },
    setTimeout(fn, ms) { assert.equal(ms, 100); callbacks.push(fn); },
    console: { error: value => errors.push(value) }
  });
  const script = new vm.Script(nativeSource(origin));
  script.runInContext(context);
  assert.equal(context.__agyNativeBootPending, true);
  for (let i = 0; i < 150; i++) callbacks.shift()();
  assert.equal(callbacks.length, 0);
  assert.equal(context.__agyNativeBootPending, undefined);
  assert.match(context.__agyCompatibilityError, /ReactDOM\.createRoot, createFileRoute, DOM #root/);
  assert.deepEqual(errors, [context.__agyCompatibilityError]);
  script.runInContext(context);
  assert.equal(context.__agyNativeBootPending, true);
  assert.equal(callbacks.length, 1);
});

test('native build hash includes helpers and bindings while ignoring window data', () => {
  const origin = 'https://127.0.0.1:5000';
  const hash = (...args) => nativeSource(...args).match(/__agyNativeBuildHash="([0-9a-f]+)"/)[1];
  const initial = hash(origin);
  const originalRead = fs.readFileSync;
  let changedFile;
  try {
    fs.readFileSync = (file, ...args) => {
      const data = originalRead(file, ...args);
      return String(file).endsWith(changedFile) ? data + '\n// changed fixture' : data;
    };
    syncBuiltinESMExports();
    for (changedFile of ['native-bindings.js', 'client-bus.js', 'native-ui.js', 'logo.svg']) {
      assert.notEqual(hash(origin), initial, changedFile);
    }
  } finally {
    fs.readFileSync = originalRead;
    syncBuiltinESMExports();
  }
  assert.equal(hash('https://localhost:6000', ['NewNativeName'], { initialGlobals: { __agyInitialPriorityState: { open: true } } }), initial);
  const withGlobals = nativeSource(origin, [], { initialGlobals: { __agyInitialPriorityState: { open: true }, 'bad-name': 1 } });
  assert.ok(withGlobals.includes('globalThis.__agyInitialPriorityState={"open":true};'));
  assert.ok(!withGlobals.includes('bad-name'), 'only plain identifiers are injected as globals');
});

test('mounts a healthy window while another initializes, closes failed sockets, and retains partial diagnostics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cdp-windows-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');
  const originalFetch = globalThis.fetch;
  let targets = ['slow', 'fast'].map(id => ({
    id, type: 'page', title: 'Antigravity', url: 'https://127.0.0.1:5000/c/a',
    webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/' + id
  }));
  globalThis.fetch = async () => ({ json: async () => targets });
  const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const slow = Promise.withResolvers();
  const fast = Promise.withResolvers();
  let fastMounted = false, closed = 0, stop, timeout;
  try {
    stop = startNativeIntegration({
      portFile, dataDir: join(dir, 'data'), onStatus() {}, discover: async () => [], wsl: false,
      connect: async endpoint => ({
        onEvent() {},
        socket: { addEventListener() {}, close() { if (endpoint.endsWith('/slow')) closed++; } },
        async send(method, params) {
          if (endpoint.endsWith('/slow')) {
            assert.equal(method, 'Page.getFrameTree');
            await slow.promise;
            throw new Error('Page.getFrameTree failed');
          }
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'new-document' };
          if (params?.expression?.startsWith('if(location.origin')) {
            fastMounted = true;
            fast.resolve();
          }
          return { result: { value: { version, healthy: true, mounted: 1 } } };
        }
      })
    });
    await Promise.race([fast.promise, new Promise(resolve => { timeout = setTimeout(resolve, 1000); })]);
    assert.ok(fastMounted, 'fast window must finish while the first window is blocked');
    slow.resolve();
    await stop.ready;
    assert.equal(closed, 1);
    const status = await stop.health();
    assert.equal(status.healthy, true);
    assert.equal(status.portReachable, true);
    assert.equal(status.matchedTargets, 2);
    assert.equal(status.mountedCount, 1);
    assert.equal(status.failedCount, 1);
    assert.equal(status.firstError, 'Page.getFrameTree failed');

    targets = [];
    await stop.check();
    const waiting = await stop.health();
    assert.equal(waiting.portReachable, true);
    assert.equal(waiting.matchedTargets, 0);
    assert.equal(waiting.failedCount, 0);
    assert.equal(waiting.firstError, '');
  } finally {
    clearTimeout(timeout);
    slow.resolve();
    await stop?.ready;
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CDP discovery and real WebSocket upgrades bypass NODE_USE_ENV_PROXY and HTTP_PROXY', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cdp-proxy-'));
  const portFile = join(dir, 'DevToolsActivePort');
  let cdpHits = 0, upgradeHits = 0, trapProxyHits = 0;
  const upgradedSockets = new Set();
  const cdpServer = createServer((req, res) => {
    if (req.url === '/json/list') {
      cdpHits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  cdpServer.on('upgrade', (req, socket) => {
    upgradeHits++;
    assert.equal(req.url, '/devtools/page/test');
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    upgradedSockets.add(socket);
    socket.once('close', () => upgradedSockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.once('data', () => socket.end(Buffer.from([0x88, 0])));
  });
  const proxyServer = createServer();
  proxyServer.on('connection', socket => {
    trapProxyHits++;
    socket.destroy();
  });
  try {
    await new Promise(r => cdpServer.listen(0, '127.0.0.1', r));
    await new Promise(r => proxyServer.listen(0, '127.0.0.1', r));
    writeFileSync(portFile, `${cdpServer.address().port}\n/devtools/browser/test\n`, 'utf8');
    const modUrl = pathToFileURL(resolve('lib/native-host.mjs')).href;
    const script = `import { connectCdp, startNativeIntegration } from ${JSON.stringify(modUrl)};
      let ready = false;
      const stop = startNativeIntegration({
        portFile: ${JSON.stringify(portFile)},
        parseSessionData: () => ({}),
        onStatus: () => {},
        onDebugPortReady: () => { ready = true; }
      });
      await stop.ready;
      await stop();
      if (!ready) throw new Error('debug port not reached');
      process.env.NO_PROXY = process.env.no_proxy = '';
      const cdp = await connectCdp('ws://127.0.0.1:${cdpServer.address().port}/devtools/page/test');
      cdp.socket.close();
      await new Promise(resolve => cdp.socket.addEventListener('close', resolve, { once: true }));`;
    await new Promise((resolveDone, reject) => {
      const env = {
        ...process.env,
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: `http://127.0.0.1:${proxyServer.address().port}`,
        http_proxy: `http://127.0.0.1:${proxyServer.address().port}`,
        NO_PROXY: '',
        no_proxy: ''
      };
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', c => { stderr += c; });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolveDone() : reject(new Error(stderr || `exit ${code}`)));
    });
    assert.equal(trapProxyHits, 0, 'local CDP discovery and upgrade must never traverse HTTP_PROXY');
    assert.equal(cdpHits, 1);
    assert.equal(upgradeHits, 1);
  } finally {
    for (const socket of upgradedSockets) socket.destroy();
    await new Promise(r => cdpServer.close(r));
    await new Promise(r => proxyServer.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

// A fixture plugin classifies the window as remote, the way the SSH host plugin does in production.
function remoteClassifyFixture(dir, enabled) {
  if (!enabled) return null;
  const pluginDir = join(dir, 'remote-test-plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'module.json'), JSON.stringify({ id: 'remote-test', version: '1.0.0', coreApi: 4, serverEntry: './service.mjs' }));
  writeFileSync(join(pluginDir, 'service.mjs'), `
export function registerModule(bus) {
  bus.on('window.classify', 'remote-test', async (current, { evaluate }) => {
    const remote = await evaluate('window.__testRemote').catch(() => null);
    return remote ? { kind: 'ssh', host: 'box', remote: true } : current;
  });
}
`);
  return {
    ensureInitialized() { return { installed: ['remote-test'] }; }, syncIntegrations() {}, activeIds: () => ['remote-test'], isActive: id => id === 'remote-test',
    moduleDir: id => id === 'remote-test' ? pluginDir : '', moduleManifest: () => null, listModules: () => [{ id: 'remote-test', active: true }]
  };
}

function startUnwrapWindow(dir, { failReloads = 0, ssh = false, wrappedReloads = 0, remoteReadyOnEval = 1, initialBootPending = false } = {}) {
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');
  const target = {
    id: 'win-239', type: 'page', title: 'Antigravity',
    url: 'https://127.0.0.1:5000/c/a', webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/win-239'
  };
  globalThis.fetch = async () => ({ json: async () => [target] });
  const page = { reloads: [], unwrapped: false, compatErr: initialBootPending ? '' : 'Antigravity compatibility: HC (missing); IC (missing)', bootPending: initialBootPending };
  let remoteProbes = 0;
  const listeners = new Set();
  const emit = event => { for (const listener of listeners) listener(event); };
  const stop = startNativeIntegration({
    portFile, dataDir: join(dir, 'data'), onStatus() {}, discover: async () => ['kS'], wsl: false,
    moduleRegistryOverride: remoteClassifyFixture(dir, ssh),
    connect: async () => ({
      onEvent(listener) { listeners.add(listener); },
      socket: { addEventListener() {}, close() {} },
      async send(method, params) {
        if (method === 'Fetch.enable') return {};
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'new-doc' };
        if (method === 'Page.reload') {
          page.reloads.push(params);
          if (page.reloads.length <= failReloads) throw new Error('Page.reload timed out');
          // Real Chromium clears execution contexts on every Page.reload.
          emit({ method: 'Runtime.executionContextsCleared', params: {} });
          if (page.reloads.length <= failReloads + wrappedReloads) {
            // The reload served a bundle the patcher never saw: still wrapped.
            page.compatErr = 'Antigravity compatibility: HC (missing); IC (missing)';
            page.bootPending = false;
            return {};
          }
          // Simulate unwrapped reload still missing a hypothetical future symbol so we verify no infinite reload loop
          page.unwrapped = true;
          page.bootPending = false;
          page.compatErr = 'Antigravity compatibility: FutureWidget (missing)';
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression || '');
          if (expr.includes('clientVersion:navigator.userAgent')) {
            return { result: { value: { version: '1.4.7', healthy: false, mounted: 0, compatibilityError: page.compatErr, bootPending: page.bootPending, clientVersion: '2.39.0' } } };
          }
          if (expr === 'window.__testRemote') {
            remoteProbes++;
            return { result: { value: ssh && remoteProbes >= remoteReadyOnEval } };
          }
          if (expr.includes('navigator.userAgent')) {
            return { result: { value: { ua: 'Mozilla/5.0 Antigravity/2.39.0', isHub: true, title: 'Antigravity' } } };
          }
          if (expr.includes('__agyWorkbenchUnwrapped')) {
            if (page.compatErr.startsWith('Antigravity compatibility:') && !page.unwrapped) {
              const previous = page.compatErr;
              page.compatErr = '';
              page.bootPending = true;
              return { result: { value: previous } };
            }
            return { result: { value: '' } };
          }
          const restored = expr.match(/^globalThis\.__agyCompatibilityError=("(?:[^"\\]|\\.)*");delete globalThis\.__agyNativeBootPending;$/);
          if (restored) {
            page.compatErr = JSON.parse(restored[1]);
            page.bootPending = false;
          }
          return { result: { value: true } };
        }
        return {};
      }
    })
  });
  return { stop, page };
}

test('2.39+ IIFE-isolated window reloads once with ignoreCache to unwrap /main.js and never loops on genuine symbol mismatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-239-unwrap-'));
  const originalFetch = globalThis.fetch;
  let stop;
  try {
    const started = startUnwrapWindow(dir);
    stop = started.stop;
    await stop.ready;
    assert.deepEqual(started.page.reloads, [{ ignoreCache: true }], 'should trigger one cache-bypassing reload when /main.js ran wrapped before Fetch attached');
    await stop.check();
    assert.equal(started.page.reloads.length, 1, 'must never reload a second time for the same window and origin');
    const health = await stop.health();
    assert.equal(health.compatibilityError, 'Antigravity compatibility: FutureWidget (missing)');
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an SSH window revalidates its cached bundle first and bypasses the cache only if it stays wrapped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-239-unwrap-ssh-'));
  const originalFetch = globalThis.fetch;
  let stop;
  try {
    const started = startUnwrapWindow(dir, { ssh: true, wrappedReloads: 1 });
    stop = started.stop;
    await stop.ready;
    assert.deepEqual(started.page.reloads, [{ ignoreCache: false }]);
    await stop.check();
    assert.deepEqual(started.page.reloads, [{ ignoreCache: false }, { ignoreCache: true }]);
    await stop.check();
    assert.equal(started.page.reloads.length, 2, 'never more than two reloads for one SSH window');
    const health = await stop.health();
    assert.equal(health.windows[0]?.sshHost, 'box', 'SSH window keeps its host classification across unwrap reloads');
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('poll re-classifies an SSH window if initial attach missed remote classification before reload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-239-reclassify-ssh-'));
  const originalFetch = globalThis.fetch;
  let stop;
  try {
    const started = startUnwrapWindow(dir, { ssh: true, wrappedReloads: 1, remoteReadyOnEval: 2, initialBootPending: true });
    stop = started.stop;
    await stop.ready;
    assert.equal(started.page.reloads.length, 0);
    started.page.bootPending = false;
    started.page.compatErr = 'Antigravity compatibility: HC (missing); IC (missing)';
    await stop.check();
    assert.deepEqual(started.page.reloads, [{ ignoreCache: false }]);
    const health = await stop.health();
    assert.equal(health.windows[0]?.sshHost, 'box');
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('interceptWorkbenchMainScript fulfills 304 responses when ETag resolves locally and passes through on mismatch', async () => {
  const calls = [];
  const client = {
    async send(method, params, timeout) {
      calls.push({ method, params, timeout });
      return {};
    }
  };
  const target = 'http://127.0.0.1:39979/main.js';
  const wrapped = '(function(){"use strict";var hidden=42;}).call(this);';

  const ok = await interceptWorkbenchMainScript(client, {
    requestId: 'r-304-hit',
    request: { url: target, method: 'GET' },
    responseStatusCode: 304,
    responseHeaders: [{ name: 'Etag', value: 'W/"same-etag"' }, { name: 'Cache-Control', value: 'no-cache' }]
  }, target, {
    resolveByEtag: async etag => etag === 'W/"same-etag"' ? wrapped : ''
  });
  assert.equal(ok, true);
  assert.equal(calls.some(c => c.method === 'Fetch.getResponseBody'), false, '304 hit should not call Fetch.getResponseBody');
  const fulfilled = calls.find(c => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'r-304-hit');
  assert.ok(fulfilled);
  assert.equal(fulfilled.params.responseCode, 200);
  assert.equal(fulfilled.params.responseHeaders.some(h => h.name.toLowerCase() === 'content-type' && /javascript/.test(h.value)), true);
  assert.equal(fulfilled.params.responseHeaders.some(h => h.name.toLowerCase() === 'cache-control' && h.value === 'no-store'), true);
  assert.match(Buffer.from(fulfilled.params.body, 'base64').toString('utf8'), /__agyWorkbenchUnwrapped=!0/);

  const missed = await interceptWorkbenchMainScript(client, {
    requestId: 'r-304-miss',
    request: { url: target, method: 'GET' },
    responseStatusCode: 304,
    responseHeaders: [{ name: 'Etag', value: 'W/"other-version"' }]
  }, target, {
    resolveByEtag: async etag => etag === 'W/"same-etag"' ? wrapped : ''
  });
  assert.equal(missed, false);
  assert.equal(calls.some(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'r-304-miss'), true);

  const fallbackReqHeader = await interceptWorkbenchMainScript(client, {
    requestId: 'r-304-inm',
    request: { url: target, method: 'GET', headers: { 'If-None-Match': 'W/"same-etag"' } },
    responseStatusCode: 304,
    responseHeaders: []
  }, target, {
    resolveByEtag: async etag => etag === 'W/"same-etag"' ? wrapped : ''
  });
  assert.equal(fallbackReqHeader, true);

  const wildcardIgnored = await interceptWorkbenchMainScript(client, {
    requestId: 'r-304-wild',
    request: { url: target, method: 'GET', headers: { 'If-None-Match': '*' } },
    responseStatusCode: 304,
    responseHeaders: []
  }, target, {
    resolveByEtag: async () => wrapped
  });
  assert.equal(wildcardIgnored, false);
  assert.equal(calls.some(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'r-304-wild'), true);

  await interceptWorkbenchMainScript({
    async send(method, params, timeout) {
      calls.push({ method, params, timeout });
      return method === 'Fetch.getResponseBody' ? { body: wrapped, base64Encoded: false } : {};
    }
  }, {
    requestId: 'r-200-timeout',
    request: { url: target, method: 'GET' },
    responseStatusCode: 200,
    responseHeaders: []
  }, target, { bodyTimeoutMs: 120000 });
  const bodyCall = calls.find(c => c.method === 'Fetch.getResponseBody' && c.params.requestId === 'r-200-timeout');
  assert.equal(bodyCall?.timeout, 120000);
});

test('SSH window fulfills 304 /main.js from matching local loopback ETag without downloading over SSH', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ssh-304-etag-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');
  const wrapped = '(function(){"use strict";var kS=1;}).call(this);';
  let localHits = 0;
  const localServer = createServer((req, res) => {
    if (req.url?.startsWith('/main.js')) {
      localHits++;
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', ETag: 'W/"v241-same"' });
      res.end(wrapped);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => localServer.listen(0, '127.0.0.1', resolve));
  const localPort = localServer.address().port;
  const originalFetch = globalThis.fetch;
  const listenersByUrl = new Map();
  const callsByUrl = new Map();
  let stop;
  try {
    const localTarget = { id: 'win-local', type: 'page', title: 'Antigravity', url: `http://127.0.0.1:${localPort}/c/a`, webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/local' };
    const sshTarget = { id: 'win-ssh', type: 'page', title: 'Antigravity', url: 'http://127.0.0.1:39979/c/b', webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/ssh' };
    globalThis.fetch = async () => ({ json: async () => [localTarget, sshTarget] });
    stop = startNativeIntegration({
      portFile, dataDir: join(dir, 'data'), onStatus() {}, discover: async () => ['kS'], wsl: false,
      moduleRegistryOverride: remoteClassifyFixture(dir, true),
      connect: async wsUrl => {
        const isSsh = wsUrl.endsWith('/ssh');
        const list = [];
        const calls = [];
        listenersByUrl.set(wsUrl, list);
        callsByUrl.set(wsUrl, calls);
        return {
          onEvent(fn) { list.push(fn); },
          socket: { addEventListener() {}, close() {} },
          async send(method, params, timeout) {
            calls.push({ method, params, timeout });
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
            if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'doc' };
            if (method === 'Runtime.evaluate') {
              const expr = String(params?.expression || '');
              if (expr === 'window.__testRemote') return { result: { value: isSsh } };
              if (expr.includes('navigator.userAgent')) return { result: { value: { ua: 'Antigravity/2.41.1', isHub: true, title: 'Antigravity' } } };
              if (expr.includes('__agyWorkbenchUnwrapped')) return { result: { value: '' } };
              return { result: { value: true } };
            }
            return {};
          }
        };
      }
    });
    await stop.ready;
    const sshListeners = listenersByUrl.get(sshTarget.webSocketDebuggerUrl) || [];
    const sshCalls = callsByUrl.get(sshTarget.webSocketDebuggerUrl) || [];

    // 1. Matching ETag on SSH 304 -> fulfilled locally as unwrapped 200 without Fetch.getResponseBody.
    await Promise.all(sshListeners.map(fn => fn({
      method: 'Fetch.requestPaused',
      params: {
        requestId: 'ssh-304-hit',
        request: { url: 'http://127.0.0.1:39979/main.js?v=2247c7df', method: 'GET' },
        responseStatusCode: 304,
        responseHeaders: [{ name: 'Etag', value: 'W/"v241-same"' }]
      }
    })));
    assert.equal(localHits >= 1, true);
    assert.equal(sshCalls.some(c => c.method === 'Fetch.getResponseBody'), false);
    const fulfilled = sshCalls.find(c => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'ssh-304-hit');
    assert.ok(fulfilled, 'SSH 304 with matching local ETag should be fulfilled as 200');
    assert.equal(fulfilled.params.responseCode, 200);
    assert.match(Buffer.from(fulfilled.params.body, 'base64').toString('utf8'), /__agyWorkbenchUnwrapped=!0/);

    // 2. Different ETag (remote runs a different Antigravity version) -> must NOT serve local script.
    await Promise.all(sshListeners.map(fn => fn({
      method: 'Fetch.requestPaused',
      params: {
        requestId: 'ssh-304-mismatch',
        request: { url: 'http://127.0.0.1:39979/main.js', method: 'GET' },
        responseStatusCode: 304,
        responseHeaders: [{ name: 'Etag', value: 'W/"v240-different"' }]
      }
    })));
    assert.equal(sshCalls.some(c => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'ssh-304-mismatch'), false);
    assert.equal(sshCalls.some(c => c.method === 'Fetch.continueRequest' && c.params.requestId === 'ssh-304-mismatch'), true);
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    await new Promise(resolve => localServer.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed 2.39+ unwrap reload keeps the diagnostic and is retried later', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-239-unwrap-fail-'));
  const originalFetch = globalThis.fetch;
  let stop;
  try {
    const started = startUnwrapWindow(dir, { failReloads: 1 });
    stop = started.stop;
    await stop.ready;
    assert.equal(started.page.reloads.length, 1);
    assert.equal(started.page.compatErr, 'Antigravity compatibility: HC (missing); IC (missing)', 'the diagnostic comes back after a failed reload');
    assert.equal(started.page.bootPending, false, 'the window is not left stuck in starting');
    await stop.check({ force: true });
    assert.equal(started.page.reloads.length, 2, 'a later check retries the reload');
    assert.equal(started.page.unwrapped, true);
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a plugin update that fails to start rolls back, and uninstall stops the plugin before its own uninstall step', { timeout: 10000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-plugin-rollback-'));
  const portFile = join(root, 'port');
  writeFileSync(portFile, '12345\n');
  const signer = makeSigner();
  const service = (version, broken = false) => `
export async function registerModule(bus) {
  ${broken ? "throw new Error('broken build');" : ''}
  bus.registerRpc('optics', 'optics.version', () => ({ version: ${JSON.stringify(version)} }));
  bus.onUnload('optics', () => { globalThis.__agyTestOpticsUnloads = (globalThis.__agyTestOpticsUnloads || 0) + 1; });
}
export async function uninstallModule() { globalThis.__agyTestOpticsUninstallSaw = globalThis.__agyTestOpticsUnloads || 0; }`;
  const settingsFile = { 'settings.mjs': 'export const PLUGIN_SETTINGS = { defaults: { opticsTestKnob: true } };' };
  const gh = { release: release(signer, [{ id: 'optics', version: '2.0.0', bytes: pluginBundle(signer, 'optics', '2.0.0', { 'service.mjs': service('2.0.0'), ...settingsFile }, { manifest: { settingsSchema: './settings.mjs' } }) }]) };
  const { fetcher } = fakeGithub(gh);
  let stop;
  const registry = createModuleRegistry({
    home: root, pluginRoot: resolve('.'), installedPluginDir: join(root, 'plugin'), dataDir: root,
    settingsStore: createSettingsStore(root), defaultSettings: DEFAULT_SETTINGS, syncIntegrations: false,
    pluginsUrl: 'https://github.com/test/agy-max-plugins', fetcher, trustedKeys: signer.keys,
    stopModule: (id, options) => stop.stopModule(id, options)
  });
  await registry.installModule('optics');
  const goodDir = registry.moduleDir('optics');
  gh.release = release(signer, [{ id: 'optics', version: '2.1.0', bytes: pluginBundle(signer, 'optics', '2.1.0', { 'service.mjs': service('2.1.0', true) }) }], { publishedAt: '2026-12-14T00:00:00.000Z' });
  await registry.updateModule('optics');
  assert.notEqual(registry.moduleDir('optics'), goodDir);

  const origin = 'https://127.0.0.1:5007';
  const target = { id: 'hub', type: 'page', title: 'Antigravity', url: `${origin}/c/test`, webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/hub' };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => [target] });
  const replies = new Map();
  let emit;
  try {
    stop = startNativeIntegration({
      portFile, dataDir: root, moduleRegistryOverride: registry, discover: async () => [], onStatus() {},
      parseSessionData: conversationId => ({ conversationId, requests: [], turns: [] }),
      connect: async () => ({
        onEvent(fn) { emit = fn; }, socket: { addEventListener() {}, close() {} },
        async send(method, params) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
          if (method === 'Runtime.callFunctionOn') {
            const [id, payload] = params.arguments.map(arg => arg.value);
            replies.set(id, JSON.parse(payload));
            return { result: { value: true } };
          }
          if (method === 'Runtime.evaluate' && params.expression === 'globalThis') return { result: { objectId: 'win' } };
          return { result: { value: true } };
        }
      })
    });
    await stop.ready;
    await emit({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, origin, auxData: { isDefault: true, frameId: 'frame' } } } });
    const rpc = (id, method, payload = {}) => emit({ method: 'Runtime.bindingCalled', params: {
      name: '__agyPowertoolsHost', executionContextId: 7, payload: JSON.stringify({ id, method, payload })
    } });
    await rpc(1, 'optics.version');
    assert.equal(replies.get(1).version, '2.0.0');
    assert.equal(registry.moduleDir('optics'), goodDir);
    assert.equal(createSettingsStore(root).get().opticsTestKnob, true, 'the loaded plugin brought its own setting');

    const dev = join(root, 'dev-source');
    fs.mkdirSync(dev);
    writeFileSync(join(dev, 'module.json'), JSON.stringify({ id: 'optics', version: '3.0.0', coreApi: 4 }));
    writeFileSync(join(dev, 'service.mjs'), service('dev'));
    await rpc(10, 'modules.mountDev', { id: 'optics', path: dev });
    await rpc(11, 'optics.version');
    assert.equal(replies.get(11).version, 'dev');
    globalThis.__agyTestOpticsUnloads = 0;
    await rpc(12, 'modules.unmountDev', { id: 'optics' });
    assert.equal(replies.get(12).modules.find(m => m.id === 'optics').source, 'store');
    assert.equal(replies.get(12).activeIds.includes('optics'), true);
    assert.equal(globalThis.__agyTestOpticsUnloads, 1);
    assert.equal(existsSync(join(dev, 'service.mjs')), true);
    await rpc(13, 'optics.version');
    assert.equal(replies.get(13).version, '2.0.0');

    globalThis.__agyTestOpticsUnloads = 0;
    // Removing the dev mount must not report a broken store copy as running.
    const storeEntry = join(goodDir, 'service.mjs');
    const storeManifest = join(goodDir, 'module.json');
    const meta = fs.readFileSync(storeManifest, 'utf8');
    await rpc(14, 'modules.mountDev', { id: 'optics', path: dev });
    writeFileSync(storeManifest, JSON.stringify({ ...JSON.parse(meta), serverEntry: './missing.mjs' }));
    await rpc(15, 'modules.unmountDev', { id: 'optics' });
    assert.equal(replies.get(15).activeIds.includes('optics'), false);
    assert.match(replies.get(15).modules.find(m => m.id === 'optics').error, /后台入口缺失/);
    writeFileSync(storeManifest, meta);
    await rpc(16, 'modules.mountDev', { id: 'optics', path: dev });
    await rpc(17, 'modules.unmountDev', { id: 'optics' });
    assert.equal(replies.get(17).activeIds.includes('optics'), true);
    assert.ok(existsSync(storeEntry));
    globalThis.__agyTestOpticsUnloads = 0;
    await rpc(2, 'modules.uninstall', { id: 'optics' });
    assert.equal(replies.get(2).ok, true);
    assert.equal(globalThis.__agyTestOpticsUninstallSaw, 1, 'the service was unloaded before its uninstall step ran');
    assert.equal(existsSync(join(root, 'modules', 'optics')), false);
    await rpc(3, 'optics.version');
    assert.match(replies.get(3).error, /不支持/);
    assert.equal(Object.hasOwn(createSettingsStore(root).get(), 'opticsTestKnob'), false, 'and took it away on uninstall');
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    delete globalThis.__agyTestOpticsUnloads;
    delete globalThis.__agyTestOpticsUninstallSaw;
    rmSync(root, { recursive: true, force: true });
  }
});

test('a background plugin repair that fails is retried after ten minutes, and not again once it succeeds', { timeout: 10000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-plugin-repair-retry-'));
  const portFile = join(root, 'port');
  writeFileSync(portFile, '12345\n');
  const origin = 'https://127.0.0.1:5008';
  const target = { id: 'hub', type: 'page', title: 'Antigravity', url: `${origin}/c/test`, webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/hub' };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => [target] });
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const outcomes = [[{ id: 'chat-flow', ok: false, error: 'This operation was aborted' }], [{ id: 'chat-flow', ok: true }]];
  let repairs = 0, emit, stop;
  const registry = {
    ensureInitialized: () => ({ installed: [] }), syncIntegrations() {}, activeIds: () => [], isActive: () => false,
    moduleDir: () => '', moduleManifest: () => null, listModules: () => [],
    repairSelected: async () => outcomes[repairs++] || []
  };
  const settle = () => new Promise(r => setImmediate(r));
  try {
    stop = startNativeIntegration({
      portFile, dataDir: root, moduleRegistryOverride: registry, discover: async () => [], onStatus() {},
      parseSessionData: conversationId => ({ conversationId, requests: [], turns: [] }),
      connect: async () => ({
        onEvent(fn) { emit = fn; }, socket: { addEventListener() {}, close() {} },
        async send(method, params) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
          if (method === 'Runtime.evaluate' && params.expression === 'globalThis') return { result: { objectId: 'win' } };
          return { result: { value: true } };
        }
      })
    });
    await stop.ready;
    await emit({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, origin, auxData: { isDefault: true, frameId: 'frame' } } } });
    const rpc = id => emit({ method: 'Runtime.bindingCalled', params: { name: '__agyPowertoolsHost', executionContextId: 7, payload: JSON.stringify({ id, method: 'modules.list', payload: {} }) } });
    await settle();
    assert.equal(repairs, 1);
    await rpc(1); await settle();
    assert.equal(repairs, 1, 'no retry right away');
    mock.timers.tick(10 * 60 * 1000 + 1);
    await rpc(2); await settle();
    assert.equal(repairs, 2, 'retried after ten minutes');
    mock.timers.tick(60 * 60 * 1000);
    await rpc(3); await settle();
    assert.equal(repairs, 2, 'nothing left to repair');
  } finally {
    mock.timers.reset();
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test('pluginContext keeps ctx.remote live when the remote provider loads after consumers or reloads', { timeout: 10000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-plugin-remote-live-'));
  const portFile = join(root, 'port');
  writeFileSync(portFile, '12345\n');
  const consumerDir = join(root, 'consumer');
  const providerV1Dir = join(root, 'provider-v1');
  const providerV2Dir = join(root, 'provider-v2');
  for (const dir of [consumerDir, providerV1Dir, providerV2Dir]) fs.mkdirSync(dir, { recursive: true });
  writeFileSync(join(consumerDir, 'module.json'), JSON.stringify({ id: 'consumer', version: '1.0.0', coreApi: 4, order: 10, serverEntry: './service.mjs' }));
  writeFileSync(join(consumerDir, 'service.mjs'), `
export function registerModule(scope, ctx) {
  scope.registerRpc('consumer', 'consumer.remoteTag', async () => {
    if (!ctx.remote) return { hasRemote: false, tag: '' };
    return { hasRemote: true, tag: await ctx.remote.tag() };
  });
}
`);
  const writeProvider = (dir, label) => {
    writeFileSync(join(dir, 'module.json'), JSON.stringify({ id: 'provider', version: label, coreApi: 4, order: 80, serverEntry: './service.mjs' }));
    writeFileSync(join(dir, 'service.mjs'), `
export function registerModule(scope, ctx) {
  let closed = false;
  ctx.provide('remote', {
    async tag() {
      if (closed) throw new Error('SSH 远端桥接已关闭');
      return ${JSON.stringify(label)};
    }
  });
  scope.onUnload('provider', () => { closed = true; });
}
`);
  };
  writeProvider(providerV1Dir, '1.0.0');
  writeProvider(providerV2Dir, '2.0.0');

  let providerDir = providerV1Dir;
  let providerActive = true;
  const registry = {
    ensureInitialized: () => ({ installed: providerActive ? ['consumer', 'provider'] : ['consumer'] }),
    syncIntegrations() {},
    activeIds: () => (providerActive ? ['consumer', 'provider'] : ['consumer']),
    isActive: id => id === 'consumer' || (providerActive && id === 'provider'),
    moduleDir: id => (id === 'consumer' ? consumerDir : (providerActive && id === 'provider' ? providerDir : '')),
    moduleManifest: () => null,
    listModules: () => []
  };

  const origin = 'https://127.0.0.1:5009';
  const target = { id: 'hub', type: 'page', title: 'Antigravity', url: `${origin}/c/test`, webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/hub' };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => [target] });
  const replies = new Map();
  let emit, stop;
  try {
    stop = startNativeIntegration({
      portFile, dataDir: root, moduleRegistryOverride: registry, discover: async () => [], onStatus() {},
      parseSessionData: conversationId => ({ conversationId, requests: [], turns: [] }),
      connect: async () => ({
        onEvent(fn) { emit = fn; }, socket: { addEventListener() {}, close() {} },
        async send(method, params) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
          if (method === 'Runtime.callFunctionOn') {
            const [id, payload] = params.arguments.map(arg => arg.value);
            replies.set(id, JSON.parse(payload));
            return { result: { value: true } };
          }
          if (method === 'Runtime.evaluate' && params.expression === 'globalThis') return { result: { objectId: 'win' } };
          return { result: { value: true } };
        }
      })
    });
    await stop.ready;
    await emit({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, origin, auxData: { isDefault: true, frameId: 'frame' } } } });
    const rpc = (id, method, payload = {}) => emit({ method: 'Runtime.bindingCalled', params: {
      name: '__agyPowertoolsHost', executionContextId: 7, payload: JSON.stringify({ id, method, payload })
    } });

    // consumer (order 10) loaded before provider (order 80), yet still sees the live remote bridge.
    await rpc(1, 'consumer.remoteTag');
    assert.deepEqual(replies.get(1), { hasRemote: true, tag: '1.0.0' });

    // Reloading provider closes v1 and publishes v2; consumer must read v2 instead of hitting the closed v1 bridge.
    providerDir = providerV2Dir;
    await rpc(2, 'consumer.remoteTag');
    assert.deepEqual(replies.get(2), { hasRemote: true, tag: '2.0.0' });

    // Unloading provider clears ctx.remote cleanly instead of leaving a closed bridge behind.
    providerActive = false;
    await rpc(3, 'consumer.remoteTag');
    assert.deepEqual(replies.get(3), { hasRemote: false, tag: '' });
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test('a shutdown during connect or discovery cannot inject a new renderer or leave a script behind', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-stop-attach-'));
  const portFile = join(root, 'port');
  writeFileSync(portFile, '12345\n');
  const target = { id: 'hub', type: 'page', title: 'Antigravity', url: 'https://127.0.0.1:5007/c/test', webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/hub' };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => [target] });
  t.after(() => { globalThis.fetch = originalFetch; rmSync(root, { recursive: true, force: true }); });
  for (const stage of ['connect', 'discover', 'add']) {
    const gate = Promise.withResolvers(), reached = Promise.withResolvers();
    const delay = async phase => { if (phase === stage) { reached.resolve(); await gate.promise; } };
    const events = [];
    const stop = startNativeIntegration({
      portFile, dataDir: root, onStatus() {}, parseSessionData: () => ({}),
      discover: async () => { await delay('discover'); return []; },
      connect: async () => {
        await delay('connect');
        return {
          onEvent() {}, socket: { addEventListener() {}, close() { events.push('close'); } },
          async send(method, params) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
            if (method === 'Page.addScriptToEvaluateOnNewDocument') {
              events.push('add'); await delay('add'); return { identifier: 'script' };
            }
            if (method === 'Page.removeScriptToEvaluateOnNewDocument') events.push('remove');
            if (method === 'Runtime.evaluate' && params.expression.includes('__agyInitialModulesCatalog=')) events.push('injected');
            return { result: { value: true } };
          }
        };
      }
    });
    await reached.promise;
    await stop();
    gate.resolve();
    await stop.ready;
    assert.deepEqual(events, stage === 'add' ? ['add', 'remove', 'close'] : ['close']);
  }
});

test('purge still runs the service cleanup of a plugin whose UI could not load', async context => {
  const root = mkdtempSync(join(tmpdir(), 'agy-failed-ui-purge-'));
  const signer = makeSigner();
  const portFile = join(root, 'port');
  const index = join(root, 'index.json');
  writeFileSync(index, 'original');
  writeFileSync(portFile, '12345\n');
  const bundle = pluginBundle(signer, 'demo', '1.0.0', {
    'ui.js': 'if (',
    'service.mjs': `let busy = true;
      export function uninstallModule() {
        if (!busy) return {};
        busy = false;
        return { cleanupFailures: [{ error: 'index busy' }] };
      }`
  }, { manifest: { clientScripts: ['ui.js'], serverEntry: './service.mjs', dataFiles: ['index.json'] } });
  const registry = createModuleRegistry({
    home: root, dataDir: root, trustedKeys: signer.keys,
    stopModule: (id, options) => stop.stopModule(id, options)
  });
  await registry.importOffline(bundle);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => [] });
  const stop = startNativeIntegration({ portFile, dataDir: root, moduleRegistryOverride: registry, onStatus() {}, parseSessionData: () => ({}) });
  context.after(async () => {
    await stop();
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  });
  await stop.ready;
  const failed = await registry.uninstallModule('demo', { purgeData: true });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /index busy/);
  assert.equal(fs.readFileSync(index, 'utf8'), 'original');
  assert.equal((await registry.uninstallModule('demo', { purgeData: true })).ok, true);
  assert.equal(existsSync(index), false);
});

test('the marketplace reports effective versions and retries only failed cleanups across two windows', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-load-result-'));
  const portFile = join(root, 'port');
  writeFileSync(portFile, '12345\n');
  const signer = makeSigner();
  const make = (version, action, script = 'void 0;') => {
    const bytes = pluginBundle(signer, 'demo', version, {
      'ui.js': script,
      'service.mjs': `export function registerModule(bus) {
        ${action}
        bus.registerRpc('demo','demo.version',()=>({ version: '${version}' }));
      }`
    }, { manifest: { clientScripts: ['ui.js'], serverEntry: './service.mjs' } });
    return release(signer, [{id:'demo', version, bytes}]);
  };
  const gh = { release: make('1.0.0', `
    if (!globalThis.__demoStarted) { globalThis.__demoStarted=true; throw Error('not ready'); }
    bus.onUnload('demo',()=>{ if (!globalThis.__demoBusy) { globalThis.__demoBusy=true; throw Error('busy'); } });`) };
  const { fetcher } = fakeGithub(gh);
  const registry = createModuleRegistry({ home: root, dataDir: root, pluginsUrl:'https://github.com/test/demo', fetcher, trustedKeys: signer.keys });
  const origin = 'https://127.0.0.1:5007';
  const targets = ['a','b'].map(id => ({ id, type:'page', title:'Antigravity', url:origin+'/c/'+id, webSocketDebuggerUrl:'ws://127.0.0.1:12345/devtools/page/'+id }));
  const originalFetch = globalThis.fetch, clients = [], replies = new Map();
  globalThis.fetch = async () => ({ json: async () => targets });
  const stop = startNativeIntegration({
    portFile, dataDir:root, moduleRegistryOverride:registry, onStatus(){}, parseSessionData:()=>({}), discover:async()=>[],
    connect:async()=>({
      onEvent(fn){ clients.push(fn); }, socket:{ addEventListener(){},close(){} },
      async send(method,params) {
        if(method==='Page.getFrameTree') return {frameTree:{frame:{id:'frame'}}};
        if(method==='Page.addScriptToEvaluateOnNewDocument') return {identifier:'script'};
        if(method==='Runtime.callFunctionOn') {
          const [seq,payload]=params.arguments.map(arg=>arg.value);
          replies.set(seq,JSON.parse(payload));
        }
        if(method==='Runtime.evaluate'&&params.expression==='globalThis')return {result:{objectId:'window'}};
        return {result:{value:true}};
      }
    })
  });
  t.after(async()=>{
    await stop(); globalThis.fetch=originalFetch; delete globalThis.__demoStarted; delete globalThis.__demoBusy;
    rmSync(root,{recursive:true,force:true});
  });
  await stop.ready;
  assert.equal(clients.length,2);
  for(const fn of clients) await fn({method:'Runtime.executionContextCreated',params:{context:{id:7,origin,auxData:{isDefault:true,frameId:'frame'}}}});
  let seq=0;
  const rpc=async(method,win=0)=>{
    const id=++seq;
    await clients[win]({method:'Runtime.bindingCalled',params:{name:'__agyPowertoolsHost',executionContextId:7,payload:JSON.stringify({id,method,payload:{id:'demo'}})}});
    return replies.get(id);
  };
  assert.equal((await rpc('modules.install')).ok,false);
  const failed=(await rpc('modules.list')).modules[0];
  assert.equal(failed.active,false); assert.equal(failed.needsRepair,true);
  const batch = await rpc('modules.updateAll', 1);
  assert.deepEqual(batch.results.map(result => [result.id, result.ok]), [['demo', true]]);
  assert.equal(batch.modules[0].needsRepair, false);
  assert.equal((await rpc('demo.version')).version, '1.0.0');
  assert.deepEqual((await rpc('modules.updateAll')).results, []);
  assert.equal((await rpc('modules.install')).ok,true);
  gh.release=make('2.0.0','');
  assert.ok((await rpc('modules.update')).ok);
  assert.ok((await rpc('modules.list')).modules[0].cleanupPending);
  await rpc('modules.retryCleanup');
  assert.equal((await rpc('modules.list')).modules[0].cleanupPending,false);
  for(const i of [0,1]) assert.equal((await rpc('demo.version',i)).version,'2.0.0');
  for(const broken of [make('3.0.0',"throw Error('boot failed');"),make('4.0.0','','if (')]){
    gh.release=broken;
    const result=await rpc('modules.update');
    assert.equal(result.ok,false); assert.equal(result.version,'2.0.0');
    assert.equal((await rpc('demo.version',1)).version,'2.0.0');
  }
});

test('fetchBundleFromPage chunks large /main.js reads without splitting UTF-16 surrogate pairs and always releases remote object', async () => {
  const payload = `const A="😀";const B="🚀";const C=1;`;
  let released = [];
  const bundleObj = { status: 200, headers: { etag: '"chunk-v1"' }, source: payload };
  const client = {
    async send(method, params) {
      if (method === 'Runtime.evaluate') {
        assert.equal(params.returnByValue, false);
        return { result: { objectId: 'obj-bundle' } };
      }
      if (method === 'Runtime.callFunctionOn') {
        const fn = new Function(`return (${params.functionDeclaration});`)();
        const args = (params.arguments || []).map(a => a.value);
        return { result: { value: fn.apply(bundleObj, args) } };
      }
      if (method === 'Runtime.releaseObject') {
        released.push(params.objectId);
        return {};
      }
      return {};
    }
  };
  const res = await fetchBundleFromPage(client, 'http://127.0.0.1:4500', {}, { chunked: true, chunkChars: 10 });
  assert.equal(res.status, 200);
  assert.equal(res.source, payload);
  assert.equal(res.headers.etag, '"chunk-v1"');
  assert.deepEqual(released, ['obj-bundle']);

  released = [];
  bundleObj.status = 500;
  await assert.rejects(() => fetchBundleFromPage(client, 'http://127.0.0.1:4500', {}, { chunked: true, chunkChars: 10 }), /HTTP 500/);
  assert.deepEqual(released, ['obj-bundle']);
});

test('stop aborts in-flight /json/list fetch and closes WSL bridge created mid-poll', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-stop-race-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');
  const originalFetch = globalThis.fetch;
  let aborted = false;
  let bridgeClosed = 0;
  const endpointStarted = Promise.withResolvers();
  const endpointGate = Promise.withResolvers();
  globalThis.fetch = async (_url, opts = {}) => {
    if (opts.signal) {
      opts.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    }
    throw Object.assign(new Error('direct failed'), { code: 'ECONNREFUSED' });
  };
  try {
    const stop = startNativeIntegration({
      portFile,
      dataDir: join(dir, 'data'),
      parseSessionData: () => ({}),
      onStatus: () => {},
      wsl: true,
      createCdpBridge: () => ({
        async endpointFor() {
          endpointStarted.resolve();
          await endpointGate.promise;
          return { host: '127.0.0.1', port: 49999 };
        },
        rewriteTargets: list => list,
        async close() { bridgeClosed += 1; }
      })
    });
    await endpointStarted.promise;
    const stopping = stop();
    endpointGate.resolve();
    await stopping;
    assert.equal(aborted, true);
    assert.ok(bridgeClosed >= 1, 'WSL bridge opened during poll must be closed on stop');
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('local window always uses chunked fetchBundleFromPage fallback when direct readLocalBundle fails', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-local-chunked-'));
  const portFile = join(dir, 'DevToolsActivePort');
  writeFileSync(portFile, '54999\n');
  const localOrigin = 'https://127.0.0.1:54998';
  const localSource = `const LocalAlpha=1;const pad="${'a'.repeat(NATIVE_BUNDLE_CHUNK_CHARS - 20)}😀";const LocalBeta=2;`;
  const bundleObj = { status: 200, headers: { etag: '"local-v1"' }, source: localSource };
  const pageCalls = [];
  let directAttempts = 0;
  let capturedOpts = null;
  let discoveredNames = null;
  const baseDiscover = createNativeDeclarationCache({
    directory: join(dir, 'cache'),
    request: async () => {
      directAttempts += 1;
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:54998'), { code: 'ECONNREFUSED' });
    }
  });
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => [{ id: 'hub-local', type: 'page', title: 'Antigravity', url: `${localOrigin}/workspace`, webSocketDebuggerUrl: 'ws://127.0.0.1:54999/devtools/page/hub-local' }]
  }));
  const host = startNativeIntegration({
    dataDir: join(dir, 'data'),
    portFile,
    wsl: false,
    env: {},
    parseSessionData: () => ({}),
    onStatus: () => {},
    connect: async () => ({
      socket: { readyState: 1, addEventListener() {}, close() {} },
      onEvent() {},
      async send(method, params = {}) {
        pageCalls.push({ method, params });
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
        if (method === 'Runtime.evaluate' && params.expression?.includes('const isHub=')) {
          return { result: { value: { ua: 'Antigravity/2.41.0', isHub: true, title: 'Antigravity' } } };
        }
        if (method === 'Runtime.evaluate' && params.expression?.startsWith('fetch(')) {
          assert.equal(params.returnByValue, false, 'local window fallback must use chunked mode');
          return { result: { objectId: 'bundle-obj-1' } };
        }
        if (method === 'Runtime.callFunctionOn' && params.objectId === 'bundle-obj-1') {
          const fn = new Function(`return (${params.functionDeclaration});`)();
          const args = (params.arguments || []).map(a => a.value);
          return { result: { value: fn.apply(bundleObj, args) } };
        }
        if (method === 'Runtime.releaseObject') return {};
        return { result: { value: '' } };
      }
    }),
    discover: async (targetOrigin, opts) => {
      capturedOpts = opts;
      discoveredNames = await baseDiscover(targetOrigin, opts);
      return discoveredNames;
    }
  });
  t.after(async () => {
    await host();
    rmSync(dir, { recursive: true, force: true });
  });
  await host.ready;
  assert.equal(directAttempts, 1);
  assert.equal(capturedOpts?.preferFallback, undefined);
  assert.deepEqual([...discoveredNames], ['LocalAlpha', 'pad', 'LocalBeta']);
  assert.ok(pageCalls.filter(c => c.method === 'Runtime.callFunctionOn').length >= 3);
  assert.ok(pageCalls.some(c => c.method === 'Runtime.releaseObject' && c.params.objectId === 'bundle-obj-1'));
});

test('sanitizePollError and detectLeakedEnvProxyConfig protect secrets and expose poll diagnostics on health()', async t => {
  assert.equal(
    sanitizePollError(Object.assign(new Error("ENOENT: no such file or directory, open '/Users/alice/Library/Application Support/Antigravity/DevToolsActivePort'"), { code: 'ENOENT' })),
    'ENOENT: no such file or directory'
  );
  const agg = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new AggregateError([Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9222'), { code: 'ECONNREFUSED' })], ''), { code: 'ECONNREFUSED' })
  });
  assert.equal(sanitizePollError(agg), 'connect ECONNREFUSED 127.0.0.1:9222');
  const leaky = new Error('Proxy error http://user:pass@127.0.0.1:7890/json/list?token=mysecret at C:\\Users\\alice\\app\\file.txt');
  const clean = sanitizePollError(leaky);
  assert.ok(!clean.includes('user:pass'));
  assert.ok(!clean.includes('mysecret'));
  assert.ok(!clean.includes('C:\\Users\\alice'));

  // Redact Basic, header-style API keys, secret_access_key, private_key and PEM blocks; redact before truncating.
  // Built at runtime so secret scanners do not flag the fixture header.
  const PEM_BEGIN = kind => `-----BEGIN ${kind}PRIV${'ATE KEY'}-----`;
  const secretError = 'Authorization: Basic fixture-basic-value X-Api-Key: fixture-apikey-value secret_access_key=fixture-access-value private_key: fixture-private-value ' + PEM_BEGIN('RSA ') + 'fixture-pem-value';
  assert.ok(!sanitizePollError(new Error('PEM ' + PEM_BEGIN('') + 'pem-rsa-marker-678')).includes('pem-rsa-marker-678'));
  const sanitized = sanitizePollError(new Error(secretError));
  for (const marker of ['fixture-basic-value', 'fixture-apikey-value', 'fixture-access-value', 'fixture-private-value', 'fixture-pem-value']) {
    assert.ok(!sanitized.includes(marker), `leaked ${marker}: ${sanitized}`);
  }
  assert.ok(sanitized.includes('<redacted>'));
  assert.ok(sanitized.length <= 200);
  assert.ok(!sanitizePollError(new Error(`Basic Authentication ${'x'.repeat(40)} X-Api-Key: top-secret-marker`)).includes('top-secret-marker'));
  const boundaryLeak = sanitizePollError(new Error(`${'x'.repeat(180)} X-Api-Key: poll-boundary-secret`));
  assert.ok(!boundaryLeak.includes('poll-boundary'));
  const compatBoundary = sanitizeCompatError(`${'x'.repeat(480)} X-Api-Key: compat-boundary-secret ${'y'.repeat(100)}`);
  assert.equal(compatBoundary.length, 500);
  assert.ok(!compatBoundary.includes('compat-boundary'));
  assert.ok(!sanitizeCompatError(secretError).includes('basic-marker-123'));
  assert.equal(sanitizeCompatError(123), '');

  assert.deepEqual(detectLeakedEnvProxyConfig({}), []);
  assert.deepEqual(detectLeakedEnvProxyConfig({ NODE_USE_ENV_PROXY: '0', NODE_OPTIONS: '--max-old-space-size=4096' }), []);
  assert.deepEqual(detectLeakedEnvProxyConfig({ NODE_USE_ENV_PROXY: '1', NODE_OPTIONS: '--use-env-proxy --secret=abc' }), ['NODE_OPTIONS=--use-env-proxy', 'NODE_USE_ENV_PROXY=1']);

  const dir = mkdtempSync(join(tmpdir(), 'agy-poll-diag-'));
  const portFile = join(dir, 'DevToolsActivePort');
  const server = createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();

  const statuses = [];
  t.mock.method(globalThis, 'fetch', async () => {
    throw Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' })
    });
  });

  const host = startNativeIntegration({
    dataDir: join(dir, 'data'),
    portFile,
    wsl: false,
    env: { NODE_USE_ENV_PROXY: '1', NODE_OPTIONS: '--use-env-proxy --secret=supersecret' },
    parseSessionData: () => ({}),
    onStatus: msg => statuses.push(msg),
    discover: async () => []
  });
  t.after(async () => {
    await host();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  await host.ready;
  let health = await host.health();
  assert.equal(health.debugPortReached, false);
  assert.match(health.lastPollError, /ENOENT/);
  assert.ok(!health.lastPollError.includes(dir));
  const warnings = statuses.filter(msg => msg.includes('NODE_USE_ENV_PROXY=1') && msg.includes('NODE_OPTIONS=--use-env-proxy'));
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes('supersecret'));

  writeFileSync(portFile, `${port}\n`);
  await host.check();
  health = await host.health();
  assert.equal(health.debugPortReached, true);
  assert.equal(health.lastPollError, null);
});

test('purge passes plugin storage keys as CDP arguments and checks the current origin', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-purge-keys-'));
  const portFile = join(root, 'port');
  writeFileSync(portFile, '12345\n');
  const origin = 'https://127.0.0.1:5011';
  const key = 'sample "quoted" key';
  const plugin = join(root, 'keys');
  fs.mkdirSync(plugin);
  writeFileSync(join(plugin, 'module.json'), JSON.stringify({ id:'keys', version:'1.0.0', coreApi:4, serverEntry:'./service.mjs' }));
  writeFileSync(join(plugin, 'service.mjs'), 'export function registerModule(bus){bus.on("window.purge","keys",()=>[' + JSON.stringify(key) + '])}');
  const registry = createModuleRegistry({ home:root, dataDir:root, fetcher:null });
  await registry.mountDev('keys',plugin);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({json:async()=>[{id:'win',type:'page',title:'Antigravity',url:origin+'/c/demo',webSocketDebuggerUrl:'ws://127.0.0.1:12345/devtools/page/win'}]});
  const calls = [];
  t.after(()=>{globalThis.fetch=originalFetch;rmSync(root,{recursive:true,force:true});});
  const stop = startNativeIntegration({
    portFile,dataDir:root,moduleRegistryOverride:registry,onStatus(){},parseSessionData:()=>({}),discover:async()=>[],
    connect:async()=>({
      onEvent(){},socket:{readyState:1,addEventListener(){},close(){}},
      async send(method,params={}){
        calls.push({method,params});
        if(method==='Page.getFrameTree')return {frameTree:{frame:{id:'frame'}}};
        if(method==='Page.addScriptToEvaluateOnNewDocument')return {identifier:'script'};
        if(params.expression==='globalThis')return {result:{objectId:'page'}};
        return {result:{value:true}};
      }
    })
  });
  try { await stop.ready; } finally { await stop({purge:true}); }
  const call = calls.find(c=>c.params.functionDeclaration?.includes('localStorage.removeItem'));
  assert.equal(call.method,'Runtime.callFunctionOn');
  assert.equal(call.params.functionDeclaration.includes(key),false);
  const removed=[];
  const location={origin:'https://example.invalid',pathname:'/'};
  const run=vm.runInNewContext('('+call.params.functionDeclaration+')',{location,localStorage:{removeItem:k=>removed.push(k)}});
  const args=call.params.arguments.map(a=>a.value);
  await run(...args);
  assert.deepEqual(removed,[]);
  location.origin=origin;
  await run(...args);
  assert.deepEqual(removed,[key]);
  assert.ok(calls.some(c=>c.method==='Runtime.releaseObject'&&c.params.objectId==='page'));
});

test('poll diagnostics also redact error metadata before limiting output', () => {
  for (const key of ['name', 'code']) {
    const error = Object.assign(new Error('connection failed'), { [key]: 'X-Api-Key: fixture-metadata-value' });
    assert.doesNotMatch(sanitizePollError(error), /fixture-metadata-value/);
  }
});
