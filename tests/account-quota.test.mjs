import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeQuotaGroupsByWindow, quotaGroupMeta, resolveModelQuotaGroup } from '../lib/account-helpers.mjs';

test('resolveModelQuotaGroup matches Helium to the Gemini pool without confusing it with Helix or unknown models', () => {
  const groups = [
    { key: 'carbon', displayName: 'Gemini 4 Carbon', buckets: [] },
    { key: 'argon', displayName: 'Gemini 4 Argon', buckets: [] },
    { key: 'gemini', displayName: 'Gemini Models', buckets: [] }
  ];
  assert.equal(resolveModelQuotaGroup('Gemini Helium', groups), 'gemini');
  assert.equal(resolveModelQuotaGroup('Gemini Helium (High)', groups), 'gemini');
  assert.equal(resolveModelQuotaGroup('Orchestrator (Helium)', groups), 'gemini');
  assert.equal(resolveModelQuotaGroup('Orchestrator (Helium)', [{ key: 'carbon', buckets: [] }]), 'gemini');
  assert.equal(resolveModelQuotaGroup('Orchestrator Gemini 4 Helium Extra High', groups), 'gemini');
  assert.equal(resolveModelQuotaGroup('Gemini Helix', groups), 'gemini');
  assert.equal(resolveModelQuotaGroup('Orchestrator (Helix)', groups), 'gemini');
  assert.equal(resolveModelQuotaGroup('Orchestrator (Carbon)', groups), 'carbon');
  assert.equal(resolveModelQuotaGroup('Orchestrator (Argon)', groups), 'argon');
  assert.equal(resolveModelQuotaGroup('Orchestrator', groups), 'carbon');
  assert.equal(resolveModelQuotaGroup('Orchestrator (Krypton)', groups), '');
  assert.equal(resolveModelQuotaGroup('Gemini Krypton', groups), '');
  assert.deepEqual(quotaGroupMeta({ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h' }] }), { key: 'gemini', shortName: 'Gemini', compactName: 'Gemini' });
});


test('mergeQuotaGroupsByWindow ignores expired live 5h signals while preserving valid same-cycle quota', () => {
  const now = 1_700_000_000_000;
  const bucket = (id, window, fraction, resetTimeMs, extra = {}) => ({ bucketId: id, window, remainingFraction: fraction, resetTimeMs, ...extra });
  const baseGroups = [{
    key: 'gemini',
    displayName: 'Gemini Models',
    buckets: [
      bucket('gemini-5h', '5h', 0.8, now + 3600_000, { remaining: { case: 'remainingFraction', value: 0.8 } }),
      bucket('gemini-weekly', 'weekly', 0.6, now + 86400_000),
      bucket('gemini-extra-5h', '5h', 0.1, now + 7200_000, { disabled: true })
    ]
  }];
  const liveGroups = [{
    key: 'gemini',
    displayName: 'gemini',
    buckets: [
      bucket('gemini-5h-live', '5h', 0.1, now - 3600_000),
      bucket('gemini-weekly-live', 'weekly', 0.05, now + 86400_000)
    ]
  }];

  assert.equal(mergeQuotaGroupsByWindow(baseGroups, liveGroups, now), baseGroups, 'expired live buckets do not rewrite the base');
  const withoutTimestamps = [{ key: 'gemini', buckets: [bucket('gemini-5h-live', '5h', 0.7, null), bucket('gemini-5h-other', '5h', 0.75, null)] }];
  assert.equal(mergeQuotaGroupsByWindow(baseGroups, withoutTimestamps, now)[0].buckets[0].remainingFraction, 0.7, 'multiple untimed live values keep the lowest score');
  const current = [{
    key: 'gemini',
    displayName: 'gemini',
    buckets: [
      bucket('gemini-5h-live', '5h', 0.1, now - 3600_000),
      bucket('gemini-5h-current', '5h', 0.7, now + 3600_000)
    ]
  }];
  const merged = mergeQuotaGroupsByWindow(baseGroups, current, now);
  assert.equal(merged[0].buckets[0].remainingFraction, 0.7, 'valid live bucket still overlays the current cycle');
  assert.equal(merged[0].buckets[0].remaining.value, 0.7, 'protobuf-style fraction stays in sync');
  assert.equal(merged[0].buckets[1].remainingFraction, 0.6, 'weekly bucket stays untouched');
  assert.equal(merged[0].buckets[2].remainingFraction, 0.1, 'disabled bucket stays untouched');
  const expiredBase = [{ key: 'gemini', buckets: [{ ...baseGroups[0].buckets[0], resetTimeMs: now - 1, resetTime: { seconds: (now - 1000) / 1000 } }] }];
  const renewed = mergeQuotaGroupsByWindow(expiredBase, current, now)[0].buckets[0];
  assert.equal(renewed.remainingFraction, 0.7);
  assert.equal(renewed.resetTimeMs, now + 3600_000);
  assert.equal(renewed.resetTime, undefined, 'do not leave a stale protobuf time on a new window');

  const staleLive = [{ key: 'gemini', buckets: [bucket('gemini-5h-live', '5h', 0.3, now + 1800_000)] }];
  const unchanged = mergeQuotaGroupsByWindow(baseGroups, staleLive, now);
  assert.equal(unchanged[0].buckets[0], baseGroups[0].buckets[0], 'a different live cycle leaves the current bucket untouched');
  assert.equal(unchanged[0].buckets[0].remainingFraction, 0.8, 'a different live cycle cannot lower the current-cycle quota');
  assert.equal(unchanged[0].buckets[0].resetTimeMs, now + 3600_000, 'a different live cycle cannot replace the current reset timestamp');
  const protobufBase = [{ key: 'gemini', buckets: [{ ...baseGroups[0].buckets[0], resetTimeMs: null, resetTime: { seconds: Math.floor((now + 3600_000) / 1000), nanos: 0 } }] }];
  const protobufUnchanged = mergeQuotaGroupsByWindow(protobufBase, staleLive, now);
  assert.equal(protobufUnchanged[0].buckets[0], protobufBase[0].buckets[0], 'protobuf reset timestamps also identify the current cycle');
  assert.equal(protobufUnchanged[0].buckets[0].remainingFraction, 0.8, 'a stale protobuf reset cannot replace current-cycle quota');
  assert.deepEqual(mergeQuotaGroupsByWindow([], liveGroups, now).flatMap(group => group.buckets).map(bucket => bucket.bucketId), ['gemini-weekly-live'], 'expired 5h data is removed while valid weekly data is preserved');
  assert.deepEqual(mergeQuotaGroupsByWindow([], current, now).flatMap(group => group.buckets).map(bucket => bucket.bucketId), ['gemini-5h-current'], 'expired-only buckets are removed when live data becomes the initial base');
});

test('account and usage helpers agree on model IDs, effort suffixes and unknown providers', async () => {
  const { requestQuotaPoolKey } = await import('../lib/dashboard.mjs');
  const groups = [{ key: 'carbon' }, { key: 'argon' }, { key: 'gemini' }];
  for (const [label, expected] of [
    ['Other Pro', ''], ['External Worker', ''], ['Live Image', ''], ['Gemini Krypton', ''],
    ['gemini-pro-orchestrator-krypton', ''], ['Orchestrator (Krypton)', ''],
    ['Gemini 99 Future', 'gemini'], ['Orchestrator (Gemini 4 Krypton)', 'gemini'],
    ['gemini-pro-orchestrator', 'carbon'], ['gemini-pro-orchestrator-high', 'carbon'],
    ['gemini-pro-orchestrator-helium-high', 'gemini'], ['Gemini 3.5 Flash', 'gemini'],
    ['gemini-4-argon-high', 'argon'], ['Gemini 2.5 Pro', 'gemini'], ['Nano Banana 2', 'gemini'],
    ['Claude Opus 5.5 (Orchestrator)', 'claude'], ['Orchestrator (Gemini 4 Carbon)', 'carbon']
  ]) {
    assert.equal(resolveModelQuotaGroup(label, groups), expected, label);
    assert.equal(requestQuotaPoolKey(label, true, true, 'planner'), expected, label);
  }
  assert.equal(requestQuotaPoolKey('gemini-pro-orchestrator', true, true, 'execution'), 'gemini');
});
