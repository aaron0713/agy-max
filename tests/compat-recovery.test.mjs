import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createCompatibilityRecoveryCoordinator } from '../lib/update-manager.mjs';
import { nativeSource, startNativeIntegration } from '../lib/native-host.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { installationPaths } from '../lib/lifecycle.mjs';

const pkgVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

test('createCompatibilityRecoveryCoordinator installs same-major updates, prevents rollback loops across restarts, and resets on recovery', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-compat-coord-'));
  const paths = installationPaths(home);
  mkdirSync(paths.data, { recursive: true });
  const settings = createSettingsStore(paths.data);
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

  for (const rel of ['lib/native-host.mjs', 'lib/update-manager.mjs', 'lib/updates.mjs', 'sidecars/inspector/main.mjs']) {
    const content = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
    for (const dot of ['\u00b7', '\u2022', '\u2027', '\u30fb']) {
      assert.equal(content.includes(dot), false, `${rel} must not contain forbidden middle dot`);
    }
  }
});
