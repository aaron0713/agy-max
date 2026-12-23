import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { interceptWorkbenchMainScript, isWorkbenchScriptUrl, patchWorkbenchScript } from '../lib/workbench-resource.mjs';

const TARGET = 'http://127.0.0.1:50786/main.js';
const VERSIONED = 'http://127.0.0.1:50786/main.js?v=2247c7df';

test('isWorkbenchScriptUrl matches the cache-busted /main.js?v= URL served since Antigravity 2.41', () => {
  assert.equal(isWorkbenchScriptUrl(TARGET, TARGET), true);
  assert.equal(isWorkbenchScriptUrl('', ''), false);
  assert.equal(isWorkbenchScriptUrl(TARGET + '.map', TARGET), false);
  assert.equal(isWorkbenchScriptUrl('https://127.0.0.1:50786/main.js', TARGET), false);
  assert.equal(isWorkbenchScriptUrl(VERSIONED, TARGET), true);
  assert.equal(isWorkbenchScriptUrl('http://127.0.0.1:50786/other.js?v=1', TARGET), false);
  assert.equal(isWorkbenchScriptUrl('http://127.0.0.1:1/main.js', TARGET), false);
  assert.equal(isWorkbenchScriptUrl('not a url', TARGET), false);
});

test('interceptWorkbenchMainScript unwraps a versioned /main.js response', async () => {
  const sent = [];
  const wrapped = '(function(){"use strict";var a=1;}).call(this);';
  const client = {
    async send(method, params) {
      sent.push({ method, params });
      if (method === 'Fetch.getResponseBody') return { body: wrapped, base64Encoded: false };
      return {};
    }
  };
  const ok = await interceptWorkbenchMainScript(client, {
    requestId: 'r1',
    request: { url: VERSIONED, method: 'GET' },
    responseStatusCode: 200,
    responseHeaders: [{ name: 'ETag', value: 'x' }]
  }, TARGET);
  assert.equal(ok, true);
  const fulfill = sent.find(s => s.method === 'Fetch.fulfillRequest');
  assert.equal(fulfill.params.requestId, 'r1');
  const body = Buffer.from(fulfill.params.body, 'base64').toString('utf8');
  assert.match(body, /globalThis\.__agyWorkbenchUnwrapped=!0;var a=1;/);
  assert.equal(sent.some(s => s.method === 'Fetch.continueRequest'), false);
});

test('interceptWorkbenchMainScript lets other scripts pass through untouched', async () => {
  const sent = [];
  const client = {
    async send(method, params) {
      sent.push({ method, params });
      return {};
    }
  };
  const ok = await interceptWorkbenchMainScript(client, {
    requestId: 'r2',
    request: { url: 'http://127.0.0.1:50786/other.js', method: 'GET' },
    responseStatusCode: 200
  }, TARGET);
  assert.equal(ok, false);
  assert.deepEqual(sent.map(s => s.method), ['Fetch.continueRequest']);
});

test('patchWorkbenchScript still unwraps the 2.39+ IIFE wrapper', () => {
  const patched = patchWorkbenchScript('(function(){"use strict";var a=1;}).call(this);');
  assert.equal(patched.iifeUnwrapped, true);
  assert.match(patched.body, /^"use strict";globalThis\.__agyWorkbenchUnwrapped=!0;var a=1;$/);
});

test('patchWorkbenchScript patches both pre-2.41 and 2.41+ menu serializer and line-wrapped palette apply', () => {
  const pre241 = `(function(){'use strict';var l0={background:"#FFFFFF",foreground:"#0A0A0C",primary:"#2F75C3"},d0={background:"#070708",foreground:"#FFFFFF",primary:"#2F71E3"};function s(a,b,c="cmi"){return a.map((d,f)=>{f=d.id||\`\${c}-\${f}\`;d.onClick&&b.set(f,d.onClick);var g={id:f,label:d.label,type:"normal"};return g})}function t(h,k,u,l,b){var p=V_(l,K_[l])?Rad(b,l):b??{};hbd(h,k,u,p);}}).call(this);`;
  const r1 = patchWorkbenchScript(pre241);
  assert.equal(r1.iifeUnwrapped, true);
  assert.equal(r1.darkPresetPatched, true);
  assert.equal(r1.menuPatched, true);
  assert.match(r1.body, /label:globalThis\.__agyMenuLabel\?\.\(d\.id,d\.label\)\?\?d\.label,/);
  assert.doesNotThrow(() => new Function(r1.body));

  const v241 = `(function(){'use strict';var $$c={background:"#FFFFFF",foreground:"#0A0A0C",primary:"#2F75C3"},aad={background:"#070708",foreground:"#FFFFFF",primary:"#2F71E3"};function uxb(a,b,c="cmi"){return a.map((d,f)=>{f=d.id||\`\${c}-\${f}\`;d.onClick&&b.set(f,d.onClick);var g={id:f,label:d.nativeLabel??d.label,type:"normal"};return g})}function t(h,k,u,l,b){var p=V_(l,K_[l])?Rad(b,\nl):b??{};hbd(h,k,u,p);}}).call(this);`;
  const r2 = patchWorkbenchScript(v241);
  assert.equal(r2.iifeUnwrapped, true);
  assert.equal(r2.darkPresetPatched, true);
  assert.equal(r2.menuPatched, true);
  assert.match(r2.body, /label:globalThis\.__agyMenuLabel\?\.\(d\.id,d\.nativeLabel\?\?d\.label\)\?\?\(d\.nativeLabel\?\?d\.label\),/);
  assert.doesNotThrow(() => new Function(r2.body));
});

test('patchWorkbenchScript raises only the i18n catalog fetch timeout floor while preserving unrelated timeouts', async () => {
  const bundle = `(function(){'use strict';`
    + `function other(d){return AbortSignal.timeout(d);}`
    + `async function loadCatalog(a,b,c,d){let h={credentials:"same-origin"};d>0&&typeof AbortSignal!=="undefined"&&typeof AbortSignal.timeout==="function"&&(h.signal=AbortSignal.timeout(d));let k=await c(a,h);if(!k.ok)return console.warn(\`[i18n] Failed to fetch catalog for locale \${b}: HTTP \${k.status}\`),{catalog:null};return{catalog:await k.json()};}`
    + `globalThis.__test={other,loadCatalog};`
    + `}).call(this);`;
  const res = patchWorkbenchScript(bundle);
  assert.equal(res.i18nTimeoutPatched, true);
  assert.doesNotThrow(() => new Function(res.body));
  const seen = [];
  const ctx = vm.createContext({
    AbortSignal: { timeout: ms => { seen.push(ms); return { ms }; } },
    console: { warn() {} }
  });
  vm.runInContext(res.body, ctx);
  const fetchOk = async () => ({ ok: true, json: async () => ({ ok: 1 }) });
  ctx.__test.other(500);
  await ctx.__test.loadCatalog('/i18n/en.json', 'en', fetchOk, 1500);
  await ctx.__test.loadCatalog('/i18n/en.json', 'en', fetchOk, 45000);
  await ctx.__test.loadCatalog('/i18n/en.json', 'en', fetchOk, 0);
  assert.deepEqual(seen, [500, 30000, 45000]);
});

test('native-bindings resolves 2.41 CompactTooltip memo component and i18n sidebarItems/projectHeader', () => {
  const bindingsSrc = readFileSync(new URL('../lib/native-bindings.js', import.meta.url), 'utf8');
  const memoTooltip = { $$typeof: Symbol.for('react.memo'), type: function ({ id }) { return id; }, displayName: 'CompactTooltip' };
  const ctx = vm.createContext({
    React: {},
    createFileRoute: () => opts => opts,
    ES: () => ({ defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1 }),
    FS: () => ({ startDragTracking: 1, 'popover-trigger-element': 1, asChild: 1 }),
    GS: () => ({ arrowNavigable: 1, matchTriggerWidth: 1, collisionAvoidance: 1 }),
    HS: () => ({ asChild: 1, isMobile: 1, setIsOpen: 1 }),
    DS: () => ({ tooltipPlace: 1, secondaryAction: 1, 'main-row-trigger': 1 }),
    LG: () => ({ paddingClassName: 1, computedAriaLabel: 1, asChild: 1 }),
    fU: () => ({ onCheckedChange: 1, 'aria-describedby': 1, role:"switch" }),
    cU: ({label:a,rightElement:b,extraContent:c,descriptionId:d}) => ({ a, b, c, d }),
    QJc: ({label:a,description:b,placeholder:c}) => ({ label: a, description: b, descriptionId: 1, rightElement: 1, extraContent: c }),
    RRef: ({label:a}, ref) => ({ ref, inner: ({rightElement:b,extraContent:c,descriptionId:d}) => ({ a, b, c, d }) }),
    bU: () => 'agy-card bg-transparent rounded-xl border border-border overflow-hidden divide-y divide-border',
    dU: () => ({ headerRight: 1, defaultCollapsed: 1, forceExpanded: 1 }),
    ax: ({name:a}) => ({ a, cls: 'google-symbols', Icon: 1 }),
    i3: ({trigger:a}) => ({ a, triggerVisible: 1, onCollapseComplete: 1, defaultExpanded: 1 }),
    JG: memoTooltip,
    JK: () => ({ ownsHighlight: 1, onHighlightExit: 1, onSearchQueryChange: 1 }),
    KK: () => ({ asChild: 1, openOnHover: 1, closeDelay: 1, "data-no-drag": 1 }),
    LK: () => ({ collisionBoundary: 1, pad: 1, alignOffset: 1, keepMounted: 1 }),
    MK: () => ({ highlighted: 1, selected: 1, action: 1, description: 1, managedHighlight: 1 }),
    vM: a => a?.sourceTrajectoryStepInfo?.stepIndex,
    cd: (schema, value) => ({ schema, value }),
    O: { CascadeConfigSchema: {} },
    wsd: (checkpointConfig=void 0) => { const x=cd(O.CascadeConfigSchema,checkpointConfig); return { lookupCustomModelInfo: 1, customModelInfoOverride: 1, x }; },
    mCd: () => ({ getStepRendererConfig: 1, hasBeenCollapsed: 1, leadingSteps: 1 }),
    ATd: function m(a,{onRenameClick:b,onRestoreClick:c,onCreateGroup:d}) { return [a, b, c, d]; },
    ndd: a => ({ onlyShowFirstFewConvos: a, id: 'show-more-1', type:"show-more" }),
    Ije: () => ({ a: 'archive-project-success', b: 'delete-project-success', onArchiveClick: () => {} }),
    Ac: () => { const o = Object.create(null); o.$typeName=1; return [o.members, 'oneof']; },
    Jt: a => { a._dirtyElements=1; a._dirtyLeaves=1; a._parsed=!0; return JSON.parse('{}'); },
    ny: () => JSON.stringify({ version:1, singleParagraph: 1, type:"root" })
  });
  vm.runInContext(bindingsSrc, ctx);
  const { bindings, names } = ctx.__agyResolveNativeBindings([]);
  assert.equal(names.UP, 'cU');
  assert.equal(bindings.UP, ctx.cU);
  assert.equal(names.Sy, 'JG');
  assert.equal(bindings.Sy, memoTooltip);
  assert.equal(names.sidebarItems, 'ndd');
  assert.equal(names.projectHeader, 'Ije');
});

test('catalog timeout requires the same request and response, not an adjacent warning', () => {
  const warn = 'console.warn("[i18n] Failed to fetch catalog for locale "+locale)';
  const request = 'h.signal=AbortSignal.timeout(d));try{let k=g(await f(c(a,h)));if(!k.ok)return ' + warn;
  assert.equal(patchWorkbenchScript(request).i18nTimeoutPatched, true);
  for (const input of [
    'const unrelated=d=>AbortSignal.timeout(d);const log=locale=>' + warn,
    request.replace('c(a,h)', 'c(a,x)'), request.replace('!k.ok', '!other.ok'),
    request + request, patchWorkbenchScript(request).body
  ]) assert.equal(patchWorkbenchScript(input).i18nTimeoutPatched, false);
});
