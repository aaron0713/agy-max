import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { resolveConversationId } from '../lib/session-parser.mjs';
import { isHubTarget, isInternalSubviewTarget } from '../lib/native-host.mjs';
import { redactSensitiveText } from '../lib/sensitive-text.mjs';

const loadAdapter = (globals = {}) => {
  const context = vm.createContext({ document: { querySelector: () => null }, ...globals });
  vm.runInContext(readFileSync(new URL('../lib/native-client.js', import.meta.url), 'utf8'), context);
  return context.__agyNativeAdapter;
};

test('Remote Control rc~ conversation IDs resolve, path-like IDs do not', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-rc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const id of ['rc~host~abc', '~abc']) {
    mkdirSync(join(dir, 'brain', id, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(join(dir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), '');
  }
  assert.equal(resolveConversationId('rc~host~abc', { appDataDir: dir }), 'rc~host~abc');
  for (const id of ['~abc', 'a/b', '..', 'x'.repeat(129)]) assert.equal(resolveConversationId(id, { appDataDir: dir }), '', id);
});

test('conversation ID from /c/ paths handles rc~, percent-encoding and split views', () => {
  const { kit } = loadAdapter();
  const parse = kit.conversationIdFromPath;
  assert.equal(parse('/c/rc~a~b'), 'rc~a~b');
  assert.equal(parse('/c/rc%7Ea%7Eb?x=1'), 'rc~a~b');
  assert.equal(parse('/c/id1+id2/more'), 'id1');
  assert.equal(parse('/c/id1+'), '');
  assert.equal(parse('/c/%E0%A4%A'), '');
  assert.equal(parse('/c/a%2Fb'), '');
  assert.equal(parse('/powertools'), '');
  assert.equal(kit.validCascadeId('rc~a~b'), true);
});

test('fiber and store lookups are cached per element and dropped on dispose', () => {
  let keyScans = 0;
  const reduxStore = { getState: () => ({}), dispatch() {} };
  const fiberNode = { tag: 10, memoizedProps: { value: { store: reduxStore } }, return: null };
  const element = new Proxy({ '__reactFiber$fx': fiberNode }, { ownKeys: target => { keyScans++; return Reflect.ownKeys(target); } });
  const adapter = loadAdapter({ document: { querySelector: () => element } });
  assert.equal(adapter.store(), reduxStore);
  assert.equal(adapter.store(), reduxStore);
  assert.equal(adapter.fiber(element), fiberNode);
  assert.equal(keyScans, 1);
  adapter.dispose();
  adapter.fiber(element);
  assert.equal(keyScans, 2);
});

test('hub targets include rc~ and split-view conversation pages; internal subviews are skipped', () => {
  const page = url => ({ type: 'page', title: '', url });
  assert.equal(isHubTarget(page('http://127.0.0.1:5000/c/rc~host~abc')), true);
  assert.equal(isHubTarget(page('http://127.0.0.1:5000/c/rc%7Ehost%7Eabc')), true);
  assert.equal(isHubTarget(page('http://127.0.0.1:5000/c/id1+id2')), true);
  assert.equal(isHubTarget(page('http://127.0.0.1:5000/c/~bad')), false);
  for (const url of ['agy-mcp-app://h-1/v/2/', 'agy-browser-stream://capture/', 'agy-favicon://0123456789abcdef0123456789abcdef/']) {
    assert.equal(isInternalSubviewTarget({ type: 'iframe', url }), true, url);
  }
  assert.equal(isInternalSubviewTarget({ type: 'iframe', url: 'plugin://swarm--swarm_board-1' }), false);
});

test('Antigravity 2.42 bootstrap tokens are redacted from diagnostics', () => {
  const out = redactSensitiveText([
    'http://127.0.0.1:5000/c/abc#t=boot123',
    'http://127.0.0.1:5000/#x=1&t=boot456&y=2',
    'https://ws.dev/?csrf=c1&_workstationAccessToken=w1&_cloudshellAccessToken=s1&ok=1',
    'language_server --csrf_token c2 --extension_server_csrf_token=c3 --host_bridge_token h1 --port 1',
    'https://youtube.com/watch?v=1&t=30s'
  ].join('\n'));
  for (const secret of ['boot123', 'boot456', 'c1', 'w1', 's1', 'c2', 'c3', 'h1']) assert.ok(!out.includes(secret), secret);
  assert.match(out, /#x=1&t=<redacted>&y=2/);
  assert.match(out, /&ok=1/);
  assert.match(out, /--port 1/);
  assert.match(out, /watch\?v=1&t=30s/);
});
