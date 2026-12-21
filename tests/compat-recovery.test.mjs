import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createCompatibilityRecoveryCoordinator } from '../lib/update-manager.mjs';
import { nativeSource, startNativeIntegration } from '../lib/native-host.mjs';
import { buildCompatNoticeCopy, compatNoticeExpression, compatNoticeSyncExpression, disposeCompatNoticeExpression } from '../lib/native-compat-notice.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { installationPaths } from '../lib/lifecycle.mjs';

const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

test('createCompatibilityRecoveryCoordinator installs same-major updates, prevents rollback loops across restarts, and resets on recovery', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-compat-coord-'));
  const paths = installationPaths(home);
  mkdirSync(paths.data, { recursive: true });
  const settings = createSettingsStore(paths.data);
  settings.set({ autoInstallUpdates: true });
  let clock = 1_700_000_000_000;
  let release = { status: 'available', version: '1.99.0', canInstall: true };
  let status = { status: 'idle' };
  const installs = [];
  const logs = [];
  let checks = 0;

  try {
    const makeCoord = (extra = {}) => createCompatibilityRecoveryCoordinator({
      currentVersion: '1.6.1',
      home,
      settings,
      now: () => clock,
      checkUpdates: async () => { checks += 1; return release; },
      getUpdateStatus: () => status,
      installUpdate: async opts => { installs.push(opts); return { status: 'preparing', version: opts.expectedVersion }; },
      onStatus: msg => logs.push(msg),
      ...extra
    });

    // Cross-major updates are never auto-installed
    release = { status: 'available', version: '2.0.0', canInstall: true };
    const cross = makeCoord();
    assert.deepEqual(await cross.report({ error: 'Antigravity compatibility: X', clientVersion: '2.42.0' }), {
      action: 'skip',
      reason: 'cross-major',
      version: '2.0.0'
    });
    assert.equal(installs.length, 0);

    // Same-major installable update triggers hot-update and persists compat-recovery.json
    release = { status: 'available', version: '1.99.0', canInstall: true };
    const coord = makeCoord();
    const res = await coord.report({ error: 'Antigravity compatibility: HC (missing)', clientVersion: '2.42.0' });
    assert.equal(res.action, 'installing');
    assert.equal(res.version, '1.99.0');
    assert.equal(installs.length, 1);
    assert.equal(existsSync(join(paths.data, 'compat-recovery.json')), true);

    // After a simulated sidecar restart within 24h, the same version is NOT re-attempted
    const restarted = makeCoord();
    const repeat = await restarted.report({ error: 'Antigravity compatibility: HC (missing)', clientVersion: '2.42.0' });
    assert.deepEqual(repeat, { action: 'skip', reason: 'already-attempted', version: '1.99.0' });
    assert.equal(installs.length, 1);

    // Reset clears persisted attempt record and invalidates old canStart()
    assert.equal(installs[0].canStart(), true);
    coord.reset();
    assert.equal(installs[0].canStart(), false);
    assert.equal(existsSync(join(paths.data, 'compat-recovery.json')), false);

    // Remote SSH and disabled settings skip without checking network
    const prevChecks = checks;
    assert.deepEqual(await makeCoord({ remoteSsh: true }).report({ error: 'compat' }), { action: 'skip', reason: 'remote-ssh' });
    settings.set({ enabled: false });
    assert.deepEqual(await makeCoord().report({ error: 'compat' }), { action: 'skip', reason: 'disabled' });
    assert.equal(checks, prevChecks);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('startNativeIntegration stops re-injecting on hard compatibility failure, notifies sidecar recovery once, and resets when healthy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-compat-e2e-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');
  const origin = 'https://127.0.0.1:5000';
  const originalFetch = globalThis.fetch;
  const statuses = [];
  const installs = [];
  let recoveryCalls = 0;
  let evalCount = 0;

  const settings = createSettingsStore(join(dir, 'data'));
  const recovery = createCompatibilityRecoveryCoordinator({
    currentVersion: pkgVersion,
    home: dir,
    settings,
    checkUpdates: async () => ({ status: 'available', version: `${pkgVersion.split('.')[0]}.99.0`, canInstall: true }),
    getUpdateStatus: () => ({ status: 'idle' }),
    installUpdate: async opts => { installs.push(opts); return { status: 'preparing', version: opts.expectedVersion }; },
    onStatus: msg => statuses.push(msg)
  });

  settings.set({ autoInstallUpdates: true });
  const buildHash = nativeSource(origin).match(/__agyNativeBuildHash="([0-9a-f]+)"/)[1];
  const rendererGlobals = {
    location: { origin },
    document: { readyState: 'complete', head: {}, body: {}, getElementById: () => ({ firstElementChild: {} }) },
    ReactDOM: { createRoot: () => ({ render() {}, unmount() {} }) },
    createFileRoute: () => {},
    __agyWorkbenchUnwrapped: true,
    setTimeout: fn => { queueMicrotask(fn); return 1; },
    console: { error() {}, log() {} }
  };
  rendererGlobals.window = rendererGlobals;
  rendererGlobals.top = rendererGlobals;
  rendererGlobals.globalThis = rendererGlobals;
  const rendererCtx = vm.createContext(rendererGlobals);

  let stop;
  let pendingReport = Promise.resolve();
  try {
    globalThis.fetch = async () => ({
      ok: true,
      async json() {
        return [{
          id: 'win-compat-e2e',
          type: 'page',
          title: 'Antigravity',
          url: `${origin}/workspace`,
          webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/win-compat-e2e'
        }];
      }
    });
    stop = startNativeIntegration({
      parseSessionData: () => ({}),
      portFile,
      dataDir: join(dir, 'data'),
      settings,
      onStatus: msg => statuses.push(msg),
      onCompatibilityError: info => {
        pendingReport = recovery.report(info);
      },
      onCompatibilityRecovered: () => {
        recoveryCalls += 1;
        recovery.reset();
      },
      discover: async () => [],
      connect: async () => ({
        socket: { addEventListener() {}, close() {} },
        onEvent() {},
        async send(method, params = {}) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
          if (method === 'Runtime.evaluate') {
            const expr = String(params.expression || '');
            if (expr.includes('navigator.userAgent') && expr.includes('isHub')) {
              return { result: { value: { ua: 'Mozilla/5.0 Antigravity/2.42.0', isHub: true, title: 'Antigravity' } } };
            }
            if (expr.includes(`__agyNativeBuildHash=${JSON.stringify(buildHash)}`)) {
              evalCount += 1;
              vm.runInContext(expr, rendererCtx);
              return {};
            }
            if (expr.includes('__agyWorkbenchUnwrapped')) {
              return { result: { value: '' } };
            }
            if (expr.includes('compatBlocked')) {
              return { result: { value: vm.runInContext(`(${expr})`, rendererCtx) } };
            }
          }
          return {};
        }
      })
    });
    await stop.ready;
    assert.equal(evalCount, 1);
    assert.equal(rendererGlobals.__agyCompatibilityBlocked, true);

    // First poll sees compatBlocked=true -> does NOT re-inject, logs once, triggers auto-update
    await stop.check();
    const reportRes = await pendingReport;
    assert.equal(evalCount, 1, 'hard compatibility failure must not loop re-injection');
    assert.equal(reportRes.action, 'installing');
    assert.equal(installs.length, 1);
    assert.equal(statuses.filter(msg => msg.includes('界面兼容失败 (Antigravity 2.42.0)')).length, 1);

    // Second poll does not duplicate log or re-install
    await stop.check();
    await pendingReport;
    assert.equal(evalCount, 1);
    assert.equal(installs.length, 1);
    assert.equal(statuses.filter(msg => msg.includes('界面兼容失败 (Antigravity 2.42.0)')).length, 1);

    // Recovery resets coordinator and invalidates previous canStart()
    rendererGlobals.__agyPowertools = {
      version: pkgVersion,
      buildHash,
      status: { healthy: true }
    };
    delete rendererGlobals.__agyCompatibilityError;
    delete rendererGlobals.__agyCompatibilityBlocked;
    await stop.check();
    assert.equal(recoveryCalls, 1);
    assert.equal(installs[0].canStart(), false);
  } finally {
    recovery.dispose();
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sidecar main wires createCompatibilityRecoveryCoordinator cleanly without forbidden middle dots', () => {
  const mainSrc = readFileSync(new URL('../sidecars/inspector/main.mjs', import.meta.url), 'utf8');
  assert.match(mainSrc, /createCompatibilityRecoveryCoordinator\(/);
  assert.match(mainSrc, /onCompatibilityError\(/);
  assert.match(mainSrc, /onCompatibilityRecovered\(/);
  assert.match(mainSrc, /compatRecovery\.dispose\(\)/);

  for (const rel of ['lib/native-compat-notice.mjs', 'lib/native-host.mjs', 'lib/update-manager.mjs', 'lib/updates.mjs', 'sidecars/inspector/main.mjs']) {
    const content = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
    for (const dot of ['\u00b7', '\u2022', '\u2027', '\u30fb']) {
      assert.equal(content.includes(dot), false, `${rel} must not contain forbidden middle dot`);
    }
  }
});

function createFakeDom() {
  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.attributes = new Map();
      this.style = {};
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.parentElement = null;
      this.listeners = new Map();
      this.textContent = '';
      this.value = '';
      this.hidden = false;
      this.disabled = false;
    }
    get firstChild() { return this.children[0] || null; }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === body) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) { this.attributes.delete(k); }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      child.parentElement = null;
      return child;
    }
    remove() { this.parentNode?.removeChild(this); }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() {
      for (const fn of this.listeners.get('click') || []) fn();
    }
    findByTestId(id) {
      if (this.getAttribute('data-testid') === id) return this;
      for (const child of this.children) {
        const hit = child.findByTestId(id);
        if (hit) return hit;
      }
      return null;
    }
  }
  const body = new FakeElement('body');
  const document = {
    body,
    createElement: tag => new FakeElement(tag)
  };
  return { body, document };
}

test('zero-binding compat fallback notice renders, toggles diagnostics, copies, checks/installs updates, dismisses, and disposes cleanly', async () => {
  assert.match(buildCompatNoticeCopy('zh-CN').title, /Antigravity Max/);
  assert.match(buildCompatNoticeCopy('en').title, /Antigravity Max/);
  assert.match(buildCompatNoticeCopy('zh-TW').title, /Antigravity Max/);

  const { body, document } = createFakeDom();
  const rpcCalls = [];
  let copiedText = '';
  const origin = 'https://127.0.0.1:5000';
  const globals = {
    location: { origin },
    document,
    navigator: {
      clipboard: { writeText: async text => { copiedText = text; } }
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    __agyPowertoolsHost(raw) {
      const msg = JSON.parse(raw);
      rpcCalls.push(msg);
      queueMicrotask(() => {
        if (msg.method === 'update.check') {
          globals.__agyPowertoolsReceive(msg.id, {
            status: 'available',
            version: '1.9.0',
            canInstall: true,
            releaseUrl: 'https://github.com/example/agy-max/releases/tag/v1.9.0'
          });
        } else if (msg.method === 'update.install') {
          globals.__agyPowertoolsReceive(msg.id, { status: 'completed', version: '1.9.0' });
        }
      });
    }
  };
  globals.window = globals;
  globals.top = globals;
  globals.globalThis = globals;
  const ctx = vm.createContext(globals);

  const mounted = vm.runInContext(compatNoticeExpression({
    pluginVersion: '1.6.1',
    clientVersion: '2.42.0',
    compatibilityError: 'Antigravity compatibility: missing HC',
    language: 'zh-CN'
  }, { origin }), ctx);
  assert.equal(mounted, true);

  const card = body.findByTestId('agy-compat-fallback-notice');
  assert.ok(card);
  assert.match(card.findByTestId('agy-compat-notice-title').textContent, /Antigravity Max/);

  // Diagnostic error box starts collapsed and expands on toggle
  const errBox = card.findByTestId('agy-compat-notice-error');
  assert.equal(errBox.hidden, true);
  card.findByTestId('agy-compat-notice-diag-toggle').click();
  assert.equal(errBox.hidden, false);
  assert.match(errBox.textContent, /missing HC/);

  // Copy diagnostic writes Max branding
  card.findByTestId('agy-compat-notice-copy-diag').click();
  await new Promise(r => setTimeout(r, 10));
  assert.match(copiedText, /Antigravity Max v1\.6\.1 \/ Antigravity 2\.42\.0 \/ Antigravity compatibility: missing HC/);

  // Manual check -> discovers 1.9.0 -> click install -> completes
  card.findByTestId('agy-compat-notice-check').click();
  await new Promise(r => setTimeout(r, 20));
  const installBtn = card.findByTestId('agy-compat-notice-install');
  assert.ok(installBtn);
  installBtn.click();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(rpcCalls.some(c => c.method === 'update.check'));
  assert.ok(rpcCalls.some(c => c.method === 'update.install' && c.version === '1.9.0'));

  // Dismiss keeps card hidden for same baseKey+version, re-shows for newer version
  card.findByTestId('agy-compat-notice-close').click();
  assert.equal(globals.__agyCompatNotice.isMounted(), false);
  assert.equal(globals.__agyCompatNotice.isDismissed(), true);
  const resyncSame = vm.runInContext(compatNoticeSyncExpression({
    pluginVersion: '1.6.1',
    clientVersion: '2.42.0',
    compatibilityError: 'Antigravity compatibility: missing HC',
    language: 'zh-CN',
    updateCheck: { status: 'available', version: '1.9.0', canInstall: true }
  }, { origin }), ctx);
  assert.equal(resyncSame, false);
  const resyncNewer = vm.runInContext(compatNoticeSyncExpression({
    pluginVersion: '1.6.1',
    clientVersion: '2.42.0',
    compatibilityError: 'Antigravity compatibility: missing HC',
    language: 'zh-CN',
    updateCheck: { status: 'available', version: '1.10.0', canInstall: true }
  }, { origin }), ctx);
  assert.equal(resyncNewer, true);
  assert.equal(globals.__agyCompatNotice.isMounted(), true);

  // Dispose removes host node and cleans global handle
  vm.runInContext(disposeCompatNoticeExpression({ origin }), ctx);
  assert.equal(globals.__agyCompatNotice, undefined);
  assert.equal(body.children.length, 0);
});

test('compat fallback notice redacts credentials from diagnostic error text', async () => {
  const { body, document } = createFakeDom();
  let copiedText = '';
  const origin = 'https://127.0.0.1:5000';
  const globals = {
    location: { origin },
    document,
    navigator: { clipboard: { writeText: async text => { copiedText = text; } } },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL
  };
  globals.window = globals;
  globals.top = globals;
  globals.globalThis = globals;
  const ctx = vm.createContext(globals);
  const secret = 'compat-fixture-secret';
  vm.runInContext(compatNoticeExpression({
    pluginVersion: '1.6.1',
    clientVersion: '2.42.0',
    compatibilityError: `Authorization: Basic ${secret} X-Api-Key: ${secret} secret_access_key=${secret} private_key: ${secret}`,
    language: 'en'
  }, { origin }), ctx);
  const card = body.findByTestId('agy-compat-fallback-notice');
  card.findByTestId('agy-compat-notice-diag-toggle').click();
  const errBox = card.findByTestId('agy-compat-notice-error');
  assert.ok(errBox.textContent.includes('<redacted>'));
  assert.ok(!errBox.textContent.includes(secret));
  card.findByTestId('agy-compat-notice-copy-diag').click();
  await new Promise(r => setTimeout(r, 10));
  assert.ok(copiedText.includes('<redacted>'));
  assert.ok(!copiedText.includes(secret));
  vm.runInContext(disposeCompatNoticeExpression({ origin }), ctx);
});

test('startNativeIntegration pushes compat notice on native.compatBlocked without CDP storms and disposes on recovery and stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-compat-notice-host-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');
  const origin = 'https://127.0.0.1:5001';
  const originalFetch = globalThis.fetch;
  const settings = createSettingsStore(join(dir, 'data'));
  const { body, document } = createFakeDom();
  let bindingHandler = null;
  let noticeEvalCalls = 0;
  let disposePowertoolsCalls = 0;
  let compatErrors = 0;

  const rendererGlobals = {
    location: { origin },
    document,
    navigator: { userAgent: 'Mozilla/5.0 Antigravity/2.43.0' },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    __agyPowertoolsHost() {}
  };
  rendererGlobals.window = rendererGlobals;
  rendererGlobals.top = rendererGlobals;
  rendererGlobals.globalThis = rendererGlobals;
  const rendererCtx = vm.createContext(rendererGlobals);

  let stop;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      async json() {
        return [{
          id: 'win-notice',
          type: 'page',
          title: 'Antigravity',
          url: `${origin}/workspace`,
          webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/win-notice'
        }];
      }
    });
    stop = startNativeIntegration({
      parseSessionData: () => ({}),
      portFile,
      dataDir: join(dir, 'data'),
      settings,
      onStatus: () => {},
      onCompatibilityError: () => { compatErrors += 1; },
      getUpdateStatus: () => ({ status: 'idle' }),
      discover: async () => [],
      connect: async () => ({
        socket: { readyState: 1, addEventListener() {}, close() {} },
        onEvent(fn) { bindingHandler = fn; },
        async send(method, params = {}) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
          if (method === 'Runtime.enable') {
            bindingHandler?.({
              method: 'Runtime.executionContextCreated',
              params: { context: { id: 7, origin, auxData: { isDefault: true, frameId: 'frame-1' } } }
            });
            return {};
          }
          if (method === 'Runtime.evaluate') {
            const expr = String(params.expression || '');
            if (expr.includes('navigator.userAgent') && expr.includes('isHub')) {
              return { result: { value: { ua: 'Mozilla/5.0 Antigravity/2.43.0', isHub: true, title: 'Antigravity' } } };
            }
            if (expr.includes('__agyCompatNotice') && !expr.includes('compatBlocked')) {
              noticeEvalCalls += 1;
              return { result: { value: vm.runInContext(expr, rendererCtx) } };
            }
            if (expr.includes('compatBlocked')) {
              return {
                result: {
                  value: {
                    restore: false,
                    healthy: false,
                    compatBlocked: true,
                    compatError: 'Antigravity compatibility: HC missing',
                    clientVersion: '2.43.0',
                    compatNoticeActive: Boolean(rendererGlobals.__agyCompatNotice?.isMounted?.())
                  }
                }
              };
            }
            if (expr === 'globalThis.__agyPowertools?.dispose()') {
              disposePowertoolsCalls += 1;
              return {};
            }
          }
          return {};
        }
      })
    });

    await stop.ready;
    // Simulate boot-time native.compatBlocked binding call
    await bindingHandler({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyPowertoolsHost',
        executionContextId: 7,
        payload: JSON.stringify({
          id: -1,
          method: 'native.compatBlocked',
          error: 'Antigravity compatibility: HC missing',
          clientVersion: '2.43.0'
        })
      }
    });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(compatErrors, 1);
    assert.equal(rendererGlobals.__agyCompatNotice?.isMounted?.(), true);
    const evalsAfterPush = noticeEvalCalls;
    assert.equal(evalsAfterPush, 1);

    // Subsequent poll with identical signature must NOT re-inject notice (no CDP storm)
    await stop.check();
    assert.equal(noticeEvalCalls, evalsAfterPush);

    // Pushing an available update snapshot syncs smoothly via lightweight sync path
    await stop.syncCompatNotice({
      updateCheck: { status: 'available', version: '1.99.0', canInstall: true, checkedAtMs: Date.now() }
    });
    assert.equal(noticeEvalCalls, evalsAfterPush + 1);
    assert.ok(body.findByTestId('agy-compat-notice-install'));

    // Shutdown disposes fallback notice AND keeps globalThis.__agyPowertools?.dispose() intact
    await stop();
    stop = null;
    assert.equal(rendererGlobals.__agyCompatNotice, undefined);
    assert.equal(disposePowertoolsCalls, 1);
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a late native.compatBlocked from a still-wrapped window reloads it once, then shows restart copy instead of "incompatible"', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-compat-late-unwrap-'));
  const portFile = join(dir, 'port');
  writeFileSync(portFile, '12345\n');
  const origin = 'https://127.0.0.1:5002';
  const originalFetch = globalThis.fetch;
  const settings = createSettingsStore(join(dir, 'data'));
  const { body, document } = createFakeDom();
  const rendererGlobals = { location: { origin }, document, navigator: { userAgent: 'Mozilla/5.0 Antigravity/2.42.0' }, setTimeout, clearTimeout, setInterval, clearInterval, URL, __agyPowertoolsHost() {} };
  rendererGlobals.window = rendererGlobals;
  rendererGlobals.top = rendererGlobals;
  rendererGlobals.globalThis = rendererGlobals;
  const rendererCtx = vm.createContext(rendererGlobals);
  const error = 'Antigravity compatibility: HC (missing); IC (missing)';
  let bindingHandler = null;
  let reloads = 0;
  let compatErrors = 0;
  let booted = false;
  let stop;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      async json() {
        return [{ id: 'win-late', type: 'page', title: 'Antigravity', url: `${origin}/workspace`, webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/win-late' }];
      }
    });
    stop = startNativeIntegration({
      parseSessionData: () => ({}),
      portFile,
      dataDir: join(dir, 'data'),
      settings,
      onStatus: () => {},
      onCompatibilityError: () => { compatErrors += 1; },
      getUpdateStatus: () => ({ status: 'idle' }),
      discover: async () => [],
      connect: async () => ({
        socket: { readyState: 1, addEventListener() {}, close() {} },
        onEvent(fn) { bindingHandler = fn; },
        async send(method, params = {}) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
          if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
          if (method === 'Page.reload') { reloads += 1; return {}; }
          if (method === 'Runtime.enable') {
            bindingHandler?.({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, origin, auxData: { isDefault: true, frameId: 'frame-1' } } } });
            return {};
          }
          if (method === 'Runtime.evaluate') {
            const expr = String(params.expression || '');
            if (expr.includes('navigator.userAgent') && expr.includes('isHub')) return { result: { value: { ua: 'Mozilla/5.0 Antigravity/2.42.0', isHub: true, title: 'Antigravity' } } };
            // Still wrapped, but the error only exists once the boot has run.
            if (expr.startsWith("typeof globalThis.__agyCompatibilityError==='string'")) return { result: { value: booted ? error : '' } };
            if (expr.includes('__agyCompatNotice') && !expr.includes('compatBlocked')) return { result: { value: vm.runInContext(expr, rendererCtx) } };
            if (expr.includes('compatBlocked')) return { result: { value: { restore: false, healthy: false, compatBlocked: true, compatError: error, needsReload: true, clientVersion: '2.42.0', compatNoticeActive: Boolean(rendererGlobals.__agyCompatNotice?.isMounted?.()) } } };
          }
          return {};
        }
      })
    });
    await stop.ready;
    // The boot only resolves bindings once the app has rendered, i.e. after attach finished its own unwrap check.
    assert.equal(reloads, 0, 'attach ran its unwrap check before the boot reported anything');
    const report = () => {
      booted = true;
      return bindingHandler({
        method: 'Runtime.bindingCalled',
        params: { name: '__agyPowertoolsHost', executionContextId: 7, payload: JSON.stringify({ id: -1, method: 'native.compatBlocked', error, clientVersion: '2.42.0', needsReload: true }) }
      });
    };
    await report();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(reloads, 1, 'the late report reloads the window to unwrap it');
    assert.equal(compatErrors, 0, 'no update-based recovery for a window that only needs a reload');
    assert.equal(rendererGlobals.__agyCompatNotice?.isMounted?.(), undefined, 'no notice while the window reloads');

    // Still wrapped after the one allowed reload: tell the user to restart rather than wait for an update.
    await report();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(reloads, 1);
    assert.equal(compatErrors, 1);
    const card = body.findByTestId('agy-compat-fallback-notice');
    assert.equal(card.findByTestId('agy-compat-notice-title').textContent, 'Antigravity Max 没能接入这个窗口');
    assert.match(card.findByTestId('agy-compat-notice-desc').textContent, /不是版本不兼容.*重启 Antigravity/);
  } finally {
    await stop?.();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('background checks and recovery installs respect persisted opt-in independently', async t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-prefs-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const settings = createSettingsStore(installationPaths(home).data);
  let checked = 0, installed = 0;
  const run = () => createCompatibilityRecoveryCoordinator({
    home, settings, currentVersion: '1.6.2',
    checkUpdates: async () => { checked++; return { status: 'available', canInstall: true, version: '1.9.0' }; },
    installUpdate: async () => { installed++; }
  }).report();
  await run();
  assert.deepEqual([checked, installed], [1, 0]);
  settings.set({ autoCheckUpdates: false, autoInstallUpdates: true });
  await run();
  assert.deepEqual([checked, installed], [1, 0]);
  settings.set({ autoCheckUpdates: true, autoInstallUpdates: false });
  await run();
  assert.deepEqual([checked, installed], [2, 0]);
  settings.set({ autoInstallUpdates: true });
  await run();
  assert.deepEqual([checked, installed], [3, 1]);
});

test('a healthy sibling window cannot clear another window’s recovery attempt', async t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-mixed-'));
  const portFile = join(home, 'port');
  writeFileSync(portFile, '12345\n');
  const settings = createSettingsStore(home);
  settings.set({ autoInstallUpdates: true });
  let installs = 0, repaired = false, resets = 0, pending;
  const coordinator = createCompatibilityRecoveryCoordinator({
    home, settings, currentVersion: '1.6.2', getUpdateStatus: () => ({ status: 'idle' }),
    checkUpdates: async () => ({ status: 'available', canInstall: true, version: '1.7.0' }),
    installUpdate: async () => { installs++; return { status: 'preparing' }; }
  });
  const targets = ['good','bad'].map(id => ({
    id, type: 'page', title: 'Antigravity', url: 'https://127.0.0.1:5001/workspace',
    webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/' + id
  }));
  const orig = globalThis.fetch;
  globalThis.fetch = async () => ({ ok:true, json: async () => targets });
  const stop = startNativeIntegration({
    portFile, settings, dataDir: home, parseSessionData: () => ({}), onStatus() {},
    onCompatibilityError: info => { pending = coordinator.report(info); },
    onCompatibilityRecovered: () => { resets++; coordinator.reset(); },
    discover: async () => [], connect: async url => ({
      socket: { readyState:1, addEventListener(){}, close(){} }, onEvent(){},
      async send(method, params = {}) {
        if (method === 'Page.getFrameTree') return { frameTree:{frame:{id:'frame'}} };
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return {identifier:'script'};
        if (params.expression?.includes('isHub')) return {result:{value:{isHub:true,title:'Antigravity'}}};
        if (params.expression?.startsWith('location.origin===') && params.expression.includes('compatBlocked')) {
          const healthy = repaired || url.endsWith('/good');
          return {result:{value:{healthy,compatBlocked:!healthy,compatError:healthy?'':'missing'}}};
        }
        return {result:{value:true}};
      }
    })
  });
  t.after(async () => { globalThis.fetch = orig; await stop(); coordinator.dispose(); rmSync(home,{recursive:true,force:true}); });
  await stop.ready;
  for(let i=0;i<2;i++){await stop.check();await pending;}
  assert.equal(resets,0);
  assert.equal(installs,1);
  repaired=true;
  await stop.check();
  assert.equal(resets,1);
});
