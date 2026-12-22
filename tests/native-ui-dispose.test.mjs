import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('a hot update tells the plugins it replaces to clean up', () => {
  const element = () => ({ dataset: {}, style: { setProperty() {}, removeProperty() {} }, toggleAttribute() {}, setAttribute() {}, removeAttribute() {}, append() {}, appendChild() {}, remove() {} });
  const Wrap = ({ children }) => children;
  const context = vm.createContext({
    document: { readyState: 'complete', title: '', head: element(), body: element(), documentElement: element(), createElement: element, addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [] },
    window: { addEventListener() {}, removeEventListener() {} },
    location: { pathname: '/', search: '' },
    navigator: { userAgent: 'Antigravity/2.42.0' },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController, URL, URLSearchParams, queueMicrotask, console,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    React: { createElement: () => null, Fragment: 'f' },
    ReactDOM: { createRoot: () => ({ render() {}, unmount() {} }) },
    HC: Wrap, IC: Wrap, JC: Wrap, KC: Wrap, GC: Wrap, Uy: Wrap, dq: Wrap, k0: Wrap, Sy: Wrap,
    __agyNativeDefaults: {}, __agyInitialSettings: { enabled: true },
    __agyNativeAdapter: { wrap: el => el, installPage: () => true },
    __agyInstalledModules: ['telemetry'],
    __agyPowertoolsHost() {}
  });
  vm.runInContext(read('../packages/core/client-bus.js'), context);
  const heard = [];
  context.__agyModuleBus.onHook('host.dispose', 'telemetry', () => heard.push('old plugin'));
  vm.runInContext(read('../lib/native-ui.js'), context);

  // Same order as nativeSource: the next bus first, then dispose() on the running UI.
  vm.runInContext(read('../packages/core/client-bus.js'), context);
  context.__agyModuleBus.onHook('host.dispose', 'telemetry', () => heard.push('new plugin'));
  context.__agyPowertools.dispose();
  assert.deepEqual(heard, ['old plugin']);
});
