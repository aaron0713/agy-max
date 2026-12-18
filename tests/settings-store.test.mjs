import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccountsStore } from '../lib/accounts.mjs';
import { createQuotaScopeGuard, shouldSyncQuotaSummary } from '../lib/account-helpers.mjs';
import { DEFAULT_SETTINGS, createSettingsStore, currentDefaults, exportSanitizedSettings, importSanitizedSettings, portableSettingKeys, registerPluginSettings } from '../lib/settings.mjs';

const raw = dir => JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));

test('renaming a valid account never drops a damaged account from the saved index', context => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-account-index-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createAccountsStore(dir, { vault: { supported: false }, appStoragePath: '' });
  const file = join(dir, 'accounts.json');
  const first = { id: 'first', email: 'first@example.test' };
  for (const damaged of [null, { id: 'saved', email: null, hasCredential: true }, { email: 'saved@example.test' }]) {
    const original = JSON.stringify({ activeId: 'first', accounts: [first, damaged] });
    writeFileSync(file, original);
    assert.throws(() => store.renameAccount('first', 'renamed'), /账号索引/);
    assert.equal(readFileSync(file, 'utf8'), original);
  }
  writeFileSync(file, JSON.stringify({ accounts: [first] }));
  assert.equal(store.renameAccount('first', 'renamed').account.alias, 'renamed');
});

test('the core defines only its own settings and keeps keys of plugins that are not loaded', () => {
  assert.deepEqual(Object.keys(DEFAULT_SETTINGS).sort(), ['accountQuotaWindow', 'accountSwitcher', 'accountViewMode', 'autoCheckUpdates', 'autoInstallUpdates', 'coldStartReopen', 'enabled', 'multiAccount', 'translateSessionTitles']);
  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-'));
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ futurePluginKey: { level: 7 }, compact: false }));
    const store = createSettingsStore(dir);
    assert.equal(Object.hasOwn(store.get(), 'futurePluginKey'), false);
    assert.throws(() => store.set({ futurePluginKey: 1 }), /设置选项无效/);
    store.set({ coldStartReopen: false });
    assert.deepEqual(raw(dir).futurePluginKey, { level: 7 });
    assert.equal(raw(dir).compact, false);
    assert.equal(raw(dir).coldStartReopen, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a plugin defines its own settings while loaded; its values survive unloading and purge removes them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-'));
  try {
    const store = createSettingsStore(dir);
    const release = registerPluginSettings({
      defaults: { demoLevel: 2, demoName: 'x', enabled: false },
      validate: (key, value) => key === 'demoLevel' ? Number.isInteger(value) && value >= 0 && value <= 5 : typeof value === 'string',
      coerce: (key, value) => key === 'demoName' ? value.trim() : value
    });
    assert.equal(store.get().demoLevel, 2);
    assert.equal(currentDefaults().demoName, 'x');
    assert.equal(currentDefaults().enabled, true, 'core keys keep core defaults');
    assert.throws(() => store.set({ demoLevel: 9 }), /设置选项无效/);
    assert.equal(store.set({ demoLevel: 4, demoName: ' cat ' }).demoName, 'cat');
    release();
    assert.equal(Object.hasOwn(store.get(), 'demoLevel'), false);
    assert.throws(() => store.set({ demoLevel: 1 }), /设置选项无效/);
    store.set({ coldStartReopen: false });
    assert.equal(raw(dir).demoLevel, 4, 'kept on disk for a reinstall');
    store.remove(['demoLevel', 'demoName', 'coldStartReopen']);
    assert.equal(Object.hasOwn(raw(dir), 'demoLevel'), false);
    assert.equal(raw(dir).coldStartReopen, false, 'core keys are never removed');
    store.restore({ demoLevel: 3, coldStartReopen: true });
    assert.equal(raw(dir).demoLevel, 3, 'restore writes plugin keys back unvalidated');
    assert.equal(raw(dir).coldStartReopen, false, 'restore never touches core keys');
    store.restore({ demoLevel: 1 });
    assert.equal(raw(dir).demoLevel, 3, 'restore never overwrites a value already there');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plugin settings migrate legacy forms, choose what is exported and imported, and declare portable keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-'));
  const release = registerPluginSettings({
    defaults: { pasteMode: 'chip', secretUrl: '', localOnly: false },
    validate: (key, value) => key === 'pasteMode' ? ['chip', 'off'].includes(value) : typeof value === (key === 'localOnly' ? 'boolean' : 'string'),
    migrate: input => (typeof input.pasteAttach === 'boolean' ? (({ pasteAttach, ...rest }) => ({ ...rest, pasteMode: pasteAttach ? 'chip' : 'off' }))(input) : input),
    exportValue: (key, value) => (key === 'secretUrl' ? value.replace(/\/\/[^@]*@/, '//') : value),
    importValue: (key, value, current) => (key === 'secretUrl' && current && !value.includes('@') ? current : value),
    portable: ['pasteMode', 'secretUrl']
  });
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ pasteAttach: false }));
    const store = createSettingsStore(dir);
    assert.equal(store.get().pasteMode, 'off');
    store.set({ secretUrl: 'http://u:p@h:1' });
    assert.equal(Object.hasOwn(raw(dir), 'pasteAttach'), false, 'legacy key migrated away on save');
    assert.equal(exportSanitizedSettings(store.get()).settings.secretUrl, 'http://h:1');
    assert.deepEqual(importSanitizedSettings({ settings: { secretUrl: 'http://h:1', unknown: 1 } }, store.get()), { secretUrl: 'http://u:p@h:1' });
    assert.deepEqual([...portableSettingKeys()].filter(k => !Object.hasOwn(DEFAULT_SETTINGS, k)).sort(), ['pasteMode', 'secretUrl']);
  } finally {
    release();
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(portableSettingKeys().has('pasteMode'), false);
});

test('exports drop secret-named fields and credentials inside URLs from any extra data', () => {
  const bundle = exportSanitizedSettings({}, { apiKey: 'sk-x', nested: { token: { accessToken: 't' }, proxyUrl: 'socks5://bob:pw@[::1]:1080', link: 'https://x.test/a@b', note: 'keep' } });
  assert.equal('apiKey' in bundle, false);
  assert.deepEqual(bundle.nested, { token: {}, proxyUrl: 'socks5://[::1]:1080', link: 'https://x.test/a@b', note: 'keep' });
  assert.equal(JSON.stringify(bundle).includes('pw@'), false);
});

test('saving a setting uses one valid snapshot and never replaces unreadable preferences', async t => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const dir = mkdtempSync(join(tmpdir(), 'agy-read-failure-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const path = join(dir, 'settings.json');
  const store = createSettingsStore(dir);
  const initial = { coldStartReopen:false, accountQuotaWindow:'weekly', inactiveSetting:45 };
  writeFileSync(path, JSON.stringify(initial));
  const original = fs.readFileSync;
  let attempts = 0;
  try {
    fs.readFileSync = (file, ...args) => {
      if (file === path && ++attempts === 1) throw Object.assign(Error('busy'), { code:'EBUSY' });
      return original(file, ...args);
    };
    syncBuiltinESMExports();
    store.set({enabled:false});
    assert.equal(attempts, 2);
    const saved = JSON.parse(original(path, 'utf8'));
    assert.deepEqual(saved, { ...DEFAULT_SETTINGS, ...initial, enabled:false });
    fs.readFileSync = (file, ...args) => {
      if (file === path) throw Object.assign(Error('busy'), { code:'EBUSY' });
      return original(file,...args);
    };
    syncBuiltinESMExports();
    assert.throws(() => store.set({enabled:true}), /busy/);
    assert.deepEqual(JSON.parse(original(path,'utf8')),saved);
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  }
  writeFileSync(path,'{broken');
  assert.throws(() => store.set({ enabled:true }));
  assert.equal(readFileSync(path,'utf8'),'{broken');
});

test('account switch advances quotaEpoch and quotaSince and drops stale or degraded quota snapshots', context => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-quota-epoch-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = 1_700_000_000_000;
  let activeSlot = { email: 'alice@example.test', hash: 'HASH_A' };
  const savedSlots = new Map([
    ['acct-a', { email: 'alice@example.test', hash: 'HASH_A' }],
    ['acct-b', { email: 'bob@example.test', hash: 'HASH_B' }]
  ]);
  const fakeVault = {
    supported: true,
    backend: 'darwin-keychain',
    probe: () => ({ supported: true, reason: '' }),
    inspectActive: () => ({ exists: true, ...activeSlot }),
    inspectSaved: id => savedSlots.has(id) ? { exists: true, ...savedSlots.get(id) } : { exists: false, hash: '', email: '' },
    hasSaved: id => savedSlots.has(id),
    saveActiveTo: id => { savedSlots.set(id, { ...activeSlot }); return { ok: true, ...activeSlot }; },
    restoreToActive: id => { activeSlot = { ...savedSlots.get(id) }; return { ok: true, ...activeSlot }; }
  };
  writeFileSync(join(dir, 'accounts.json'), JSON.stringify({
    version: 2,
    activeId: 'acct-a',
    accounts: [
      { id: 'acct-a', email: 'alice@example.test', hasCredential: true, credHash: 'HASH_A', groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: 0.9, resetTimeMs: clock + 3600_000 }] }] },
      { id: 'acct-b', email: 'bob@example.test', hasCredential: true, credHash: 'HASH_B', groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: 0.4, resetTimeMs: clock + 3600_000 }] }] }
    ]
  }));

  const store = createAccountsStore(dir, { now: () => clock, vault: fakeVault, appStoragePath: '' });
  const before = store.list();
  assert.equal(before.quotaEpoch, 0);
  const preSwitchAt = clock;

  // Switching to acct-b bumps quotaEpoch and quotaSince
  clock += 10_000;
  const switched = store.switchAccount('acct-b', { triggerRelaunch: false });
  assert.equal(switched.activeId, 'acct-b');
  assert.equal(switched.quotaEpoch, 1);
  assert.equal(switched.quotaSince, clock);

  // Clear pendingSwitch with a valid fresh sync for bob
  clock += 1000;
  const bobGroups = [{ displayName: 'Gemini', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: 0.55, resetTimeMs: clock + 3600_000 }] }];
  const freshBob = store.syncActive({ email: 'bob@example.test', groups: bobGroups, quotaEpoch: 1, fetchedAtMs: clock });
  assert.equal(freshBob.staleQuota, undefined);
  assert.equal(freshBob.accounts.find(a => a.id === 'acct-b').groups[0].buckets[0].remainingFraction, 0.55);

  // Delayed response from old epoch (0) for alice must be dropped without flipping activeId or overwriting groups
  const staleAlice = store.syncActive({
    email: 'alice@example.test',
    groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: 0.11, resetTimeMs: clock + 3600_000 }] }],
    quotaEpoch: 0,
    fetchedAtMs: preSwitchAt
  });
  assert.equal(staleAlice.staleQuota, true);
  assert.equal(staleAlice.activeId, 'acct-b');
  assert.equal(staleAlice.accounts.find(a => a.id === 'acct-a').groups[0].buckets[0].remainingFraction, 0.9);

  // Delayed pre-switch timestamp or degraded probe for bob must not overwrite bob's live groups
  const staleTimeBob = store.syncActive({
    email: 'bob@example.test',
    groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: 0.05, resetTimeMs: clock + 3600_000 }] }],
    fetchedAtMs: preSwitchAt
  });
  assert.equal(staleTimeBob.staleQuota, true);
  assert.equal(staleTimeBob.accounts.find(a => a.id === 'acct-b').groups[0].buckets[0].remainingFraction, 0.55);

  const degradedBob = store.syncActive({
    email: 'bob@example.test',
    groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'g-5h', window: '5h', remainingFraction: 0.02, resetTimeMs: clock + 3600_000 }] }],
    quotaEpoch: 1,
    fetchedAtMs: clock + 500,
    degraded: true
  });
  assert.equal(degradedBob.staleQuota, true);
  assert.equal(degradedBob.accounts.find(a => a.id === 'acct-b').groups[0].buckets[0].remainingFraction, 0.55);

  const beforeDelayed = readFileSync(join(dir, 'accounts.json'), 'utf8');
  const withoutVault = createAccountsStore(dir, { vault: { supported: false }, appStoragePath: '' });
  for (const email of ['alice@example.test', 'bob@example.test']) {
    const delayed = withoutVault.syncActive({ email, groups: bobGroups, quotaSince: switched.quotaSince, fetchedAtMs: preSwitchAt });
    assert.equal(delayed.staleQuota, true);
    assert.equal(delayed.activeId, 'acct-b');
  }
  assert.equal(readFileSync(join(dir, 'accounts.json'), 'utf8'), beforeDelayed);
  // refreshLocalQuotas rejects mismatched epoch
  const staleRefresh = store.refreshLocalQuotas({ quotaEpoch: 0 });
  assert.equal(staleRefresh.staleQuota, true);

  // createQuotaScopeGuard and shouldSyncQuotaSummary enforce epoch + timestamp isolation
  const guard = createQuotaScopeGuard({ email: 'alice@example.test', epoch: 1, sinceMs: 1000 });
  const tokA = guard.begin({ now: 1200 });
  assert.equal(guard.accept(tokA, { email: 'alice@example.test', fetchedAtMs: 1250 }), true);
  assert.equal(guard.accept(tokA, { email: 'alice@example.test', fetchedAtMs: 1250, degraded: true }), false);
  guard.advance({ email: 'bob@example.test', now: 2000 });
  assert.equal(guard.accept(tokA, { email: 'alice@example.test', fetchedAtMs: 2100 }), false);
  const tokB = guard.begin({ now: 2050 });
  assert.equal(guard.accept(tokB, { email: 'alice@example.test', fetchedAtMs: 2100 }), false);
  assert.equal(guard.accept(tokB, { email: 'bob@example.test', fetchedAtMs: 1999 }), false);
  assert.equal(guard.accept(tokB, { email: 'bob@example.test', fetchedAtMs: 2100 }), true);

  const syncGate = shouldSyncQuotaSummary({
    hasSummary: true,
    lastSyncAtMs: 2000,
    accountEmail: 'bob@example.test',
    prevAccountEmail: 'bob@example.test',
    quotaEpoch: 2,
    prevQuotaEpoch: 1,
    now: 2100
  });
  assert.equal(syncGate.sync, true);
  assert.equal(syncGate.reason, 'epoch_changed');
});
