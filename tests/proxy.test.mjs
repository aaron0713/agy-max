import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { checkForUpdates } from '../lib/updates.mjs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_PROXY_BYPASS,
  createProxyFetcher,
  httpsRequestThroughProxy,
  isValidProxyBypass,
  isValidProxyUrl,
  maskProxyUrl,
  normalizeProxyBypass,
  normalizeProxyUrl,
  parseSystemProxy,
  resolveEffectiveProxyConfig,
  shouldBypassProxy
} from '../lib/proxy.mjs';

function listenTcp(onConnection) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(onConnection);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        close: () => new Promise(done => server.close(() => done()))
      });
    });
  });
}

test('normalizeProxyUrl and normalizeProxyBypass sanitize safely and reject injections', () => {
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7897/'), 'http://127.0.0.1:7897');
  assert.equal(normalizeProxyUrl('socks5h://127.0.0.1:1080'), 'socks5h://127.0.0.1:1080');
  assert.equal(normalizeProxyUrl('http://user:pass@127.0.0.1:7890'), 'http://user:pass@127.0.0.1:7890');
  assert.equal(maskProxyUrl('http://user:secret@127.0.0.1:7890'), 'http://***@127.0.0.1:7890');
  assert.equal(maskProxyUrl('http://127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(isValidProxyUrl(''), true);

  for (const bad of [
    'ftp://127.0.0.1:21',
    'http://127.0.0.1:7897/path',
    'http://127.0.0.1:7897?a=1',
    'http://127.0.0.1:7897;calc',
    'http://127.0.0.1:7897" --foo',
    'http://127.0.0.1:99999',
    'not a url'
  ]) {
    assert.equal(isValidProxyUrl(bad), false, `expected invalid: ${bad}`);
  }

  assert.equal(normalizeProxyBypass('192.168.0.0/16; .internal.local, localhost'), 'localhost,127.0.0.1,::1,[::1],192.168.0.0/16,.internal.local');
  assert.equal(isValidProxyBypass('localhost,127.0.0.1,::1'), true);
  assert.equal(normalizeProxyBypass('[::1],::1,[::1]'), DEFAULT_PROXY_BYPASS);
  assert.equal(isValidProxyBypass('localhost"$(whoami)'), false);
  assert.equal(isValidProxyBypass('localhost\u2019;calc;\u2019'), false, 'PowerShell treats curly quotes as quotes');
});

test('shouldBypassProxy, resolveEffectiveProxyConfig, and createProxyFetcher respect agy-max dataDir, CIDR/glob rules, and abort/strict modes', async () => {
  assert.equal(shouldBypassProxy('https://localhost:8443/v1', DEFAULT_PROXY_BYPASS), true);
  assert.equal(shouldBypassProxy('https://10.20.30.40/api', '10.0.0.0/8,*.corp.local'), true);
  assert.equal(shouldBypassProxy('https://sub.corp.local/models', '10.0.0.0/8,*.corp.local'), true);
  assert.equal(shouldBypassProxy('https://api.openai.com/v1/models', '10.0.0.0/8,*.corp.local'), false);
  assert.equal(shouldBypassProxy('https://internal.dev:8443/v1', 'internal.dev:8443'), true);
  assert.equal(shouldBypassProxy('https://internal.dev:443/v1', 'internal.dev:8443'), false);

  assert.equal(shouldBypassProxy('https://api.example.com/v1', '*.example.*'), true);
  assert.equal(shouldBypassProxy('https://a.b.example.co.uk/v1', '*.example.*'), true);
  assert.equal(shouldBypassProxy('https://example.com/v1', '*.example.*'), false);
  assert.equal(shouldBypassProxy('https://notexample.com/v1', '*.example.*'), false);
  assert.equal(shouldBypassProxy('https://db.internal-us.corp/v1', '*.internal-*.corp'), true);
  assert.equal(shouldBypassProxy('https://internal-us.corp/v1', '*.internal-*.corp'), false);
  assert.equal(shouldBypassProxy('https://example.com/v1', '.example.*'), true);
  assert.equal(shouldBypassProxy('https://api.example.com/v1', '.example.*'), true);
  assert.equal(shouldBypassProxy('https://notexample.com/v1', '.example.*'), false);

  const dir = mkdtempSync(join(tmpdir(), 'agy-proxy-cfg-'));
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      proxyEnabled: true,
      proxyUrl: 'http://127.0.0.1:7897/',
      proxyBypass: '192.168.0.0/16'
    }));
    const resolved = resolveEffectiveProxyConfig({ dataDir: dir, env: { HTTPS_PROXY: 'http://127.0.0.1:9999' } });
    assert.equal(resolved.proxyUrl, 'http://127.0.0.1:7897');
    assert.ok(resolved.bypass.includes('192.168.0.0/16'));

    const closed = await listenTcp(() => {});
    const closedPort = closed.port;
    await closed.close();

    // Non-strict fetcher falls back to direct fallback when proxy port is down
    let fallbackCalls = 0;
    const lenient = createProxyFetcher({
      proxyUrl: `http://127.0.0.1:${closedPort}`,
      strictProxy: false,
      fallback: async url => {
        fallbackCalls++;
        return { ok: true, status: 200, url };
      }
    });
    const res = await lenient('https://api.openai.com/v1/models');
    assert.equal(res.ok, true);
    assert.equal(fallbackCalls, 1);

    // Strict fetcher rejects instead of leaking direct traffic
    const strict = createProxyFetcher({
      proxyUrl: `http://127.0.0.1:${closedPort}`,
      strictProxy: true,
      fallback: async () => ({ ok: true, status: 200 })
    });
    await assert.rejects(() => strict('https://api.openai.com/v1/models'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('proxy validates credentials before dialing and reports errors without exposing userinfo', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-invalid-proxy-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const malformed = 'http://user%ZZ:fixture@127.0.0.1:9';
  const limit = encodeURIComponent('中'.repeat(85));
  const boundary = `socks5://${limit}:${limit}@127.0.0.1:9`;
  assert.equal(normalizeProxyUrl(boundary), boundary);
  assert.equal(maskProxyUrl(malformed), 'http://***@127.0.0.1:9');
  assert.equal(normalizeProxyUrl('http://:fixture@127.0.0.1:9'), 'http://:fixture@127.0.0.1:9');
  for (const [url, error] of [
    [malformed, /凭据编码无效/],
    [`socks5://${limit}a:fixture@127.0.0.1:9`, /过长/],
    [`socks5h://user:${limit}a@127.0.0.1:9`, /过长/]
  ]) {
    assert.equal(normalizeProxyUrl(url), null);
    assert.equal(isValidProxyUrl(url), false);
    const strictFetch = createProxyFetcher({ proxyUrl: url, strictProxy: true, fallback: () => assert.fail('must not issue a direct request') });
    await assert.rejects(() => strictFetch('https://example.test/'), error);
    const fromEnvironment = createProxyFetcher({ dataDir, env: { HTTPS_PROXY: url }, strictProxy: true, fallback: () => assert.fail('must not issue a direct request') });
    await assert.rejects(() => fromEnvironment('https://example.test/'), error);
  }
  writeFileSync(join(dataDir, 'settings.json'), '\uFEFF' + JSON.stringify({ proxyEnabled: true, proxyUrl: malformed }));
  const fromSettings = createProxyFetcher({ dataDir, env: {}, strictProxy: true, fallback: () => assert.fail('must not issue a direct request') });
  await assert.rejects(() => fromSettings('https://example.test/'), /凭据编码无效/);
});

test('the OS system proxy is read from reg/scutil output and used only when settings and environment have none', t => {
  const reg = (enable, server) => `\r\nHKEY_CURRENT_USER\\...\\Internet Settings\r\n    ProxyEnable    REG_DWORD    ${enable}\r\n    ProxyServer    REG_SZ    ${server}\r\n    ProxyOverride    REG_SZ    localhost;127.*\r\n`;
  assert.equal(parseSystemProxy('win32', reg('0x1', '127.0.0.1:7890')), 'http://127.0.0.1:7890');
  assert.equal(parseSystemProxy('win32', reg('0x1', 'http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892')), 'http://127.0.0.1:7891');
  assert.equal(parseSystemProxy('win32', reg('0x1', 'socks=127.0.0.1:7892')), '', 'WinINet socks= is SOCKS4');
  assert.equal(parseSystemProxy('win32', reg('0x0', '127.0.0.1:7890')), '', 'disabled');
  const scutil = '<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 1\n  HTTPSPort : 1082\n  HTTPSProxy : 127.0.0.1\n  SOCKSEnable : 1\n  SOCKSPort : 1080\n  SOCKSProxy : 127.0.0.1\n}\n';
  assert.equal(parseSystemProxy('darwin', scutil), 'http://127.0.0.1:1082');
  assert.equal(parseSystemProxy('darwin', scutil.replace('HTTPSEnable : 1', 'HTTPSEnable : 0')), 'socks5://127.0.0.1:1080');
  assert.equal(parseSystemProxy('linux', scutil), '');

  const dataDir = mkdtempSync(join(tmpdir(), 'agy-system-proxy-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const systemProxy = () => 'http://127.0.0.1:7890';
  assert.equal(resolveEffectiveProxyConfig({ dataDir, env: {}, systemProxy }).proxyUrl, 'http://127.0.0.1:7890');
  assert.equal(resolveEffectiveProxyConfig({ dataDir, env: {}, systemProxy: () => 'not a url', strictProxy: true }).proxyUrl, '');
  assert.equal(resolveEffectiveProxyConfig({ dataDir, env: { HTTPS_PROXY: 'http://127.0.0.1:9999' }, systemProxy }).proxyUrl, 'http://127.0.0.1:9999');
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ proxyEnabled: true, proxyUrl: 'http://127.0.0.1:7897' }));
  assert.equal(resolveEffectiveProxyConfig({ dataDir, env: {}, systemProxy }).proxyUrl, 'http://127.0.0.1:7897');
});

for (const status of [200, 503]) test(`CONNECT tunnel closes after ${status === 200 ? 'draining the download' : 'rejecting a large error response'}`, async t => {
  const psk = Buffer.alloc(16, 7);
  const payload = Buffer.alloc((status === 200 ? 32 : 512) * 1024, 65);
  let seenConnection = '';
  const upstream = https.createServer({
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.2',
    ciphers: 'PSK-AES128-GCM-SHA256',
    pskCallback: () => psk
  }, (req, res) => {
    seenConnection = String(req.headers.connection || '');
    res.writeHead(status, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
    res.write(payload.subarray(0, 16 * 1024));
    setTimeout(() => res.end(payload.subarray(16 * 1024)), 20);
  });
  await new Promise((resolve, reject) => {
    upstream.once('error', reject);
    upstream.listen(0, '127.0.0.1', resolve);
  });
  const upstreamPort = upstream.address().port;
  t.after(() => new Promise(done => upstream.close(() => done())));

  let resolveTunnelClosed;
  const tunnelClosed = new Promise(resolve => { resolveTunnelClosed = resolve; });
  const proxy = await listenTcp(clientSock => {
    let head = Buffer.alloc(0);
    const onData = chunk => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) return;
      clientSock.off('data', onData);
      const rest = head.subarray(end + 4);
      const remote = net.connect(upstreamPort, '127.0.0.1', () => {
        clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length) remote.write(rest);
        clientSock.pipe(remote);
        remote.pipe(clientSock);
      });
      clientSock.once('close', () => { remote.destroy(); resolveTunnelClosed(); });
      remote.once('close', () => clientSock.destroy());
      clientSock.on('error', () => remote.destroy());
      remote.on('error', () => clientSock.destroy());
    };
    clientSock.on('data', onData);
  });
  t.after(() => proxy.close());

  const res = await httpsRequestThroughProxy(`https://proxy-test.example:${upstreamPort}/bundle.gz`, `http://127.0.0.1:${proxy.port}`, {
    tlsOptions: {
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      ciphers: 'PSK-AES128-GCM-SHA256',
      pskCallback: () => ({ identity: 'agy-proxy-test', psk }),
      checkServerIdentity: () => undefined
    }
  });
  assert.equal(res.status, status);
  if (status === 200) {
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(payload));
  } else {
    await assert.rejects(checkForUpdates({ currentVersion: '1.6.1', fetcher: async () => res }), /更新服务暂时不可用/);
  }
  assert.equal(seenConnection.toLowerCase(), 'keep-alive');
  let timer;
  try {
    await Promise.race([
      tunnelClosed,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('CONNECT tunnel did not close')), 2000); })
    ]);
  } finally {
    clearTimeout(timer);
    await res.body.cancel().catch(() => {});
  }
});
