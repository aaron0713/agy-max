import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { devToolsPortFile } from './paths.mjs';
import { checkBundleResponse, createNativeDeclarationCache, NATIVE_BUNDLE_MAX_LENGTH, readLocalBundle } from './native-cache.mjs';
import { interceptWorkbenchMainScript } from './workbench-resource.mjs';
import { checkForUpdates, projectInfo } from './updates.mjs';
import { reconcileInstallRecovery, startUpdate, updateStatus } from './update-manager.mjs';
import { compatNoticeExpression, compatNoticeSyncExpression, disposeCompatNoticeExpression } from './native-compat-notice.mjs';
import { createProxyFetcher } from './proxy.mjs';
import { redactSensitiveText } from './sensitive-text.mjs';
export { declaredNativeNames } from './native-cache.mjs';
import { createSettingsStore, currentDefaults, DEFAULT_SETTINGS, exportSanitizedSettings, importSanitizedSettings, portableSettingKeys, registerPluginSettings } from './settings.mjs';
import { installationPaths } from './lifecycle.mjs';
import { scheduleRelaunchWithDebugPort } from './launcher.mjs';
import { createWslCdpBridge, isWslEnvironment } from './wsl.mjs';
import { loopbackHttpRequest } from './runtime-control.mjs';
import { createHookBus } from '../packages/core/hook-bus.mjs';
import { createModuleRegistry } from '../packages/core/module-registry.mjs';
import { PUBLIC_CORE_CLIENT_HELPERS, registerPluginResolver } from '../packages/core/plugin-resolver.mjs';
import { registerModule as registerCoreMobileLink } from './mobile-link/service.mjs';
import { PLUGIN_SETTINGS as CORE_MOBILE_LINK_SETTINGS } from './mobile-link/settings.mjs';

const nativeFetch = globalThis.fetch;
const isLoopbackHost = host => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(host || '').toLowerCase());
export function ensureLoopbackNoProxyEnv(env = process.env) {
  const entries = String(env.no_proxy || env.NO_PROXY || '').split(',').map(value => value.trim()).filter(Boolean);
  for (const host of ['localhost', '127.0.0.1', '::1', '[::1]']) {
    if (!entries.some(entry => entry.toLowerCase() === host)) entries.push(host);
  }
  env.NO_PROXY = env.no_proxy = entries.join(',');
}
ensureLoopbackNoProxyEnv();

const MAX_RPC_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_CLIPBOARD_RPC_PAYLOAD_BYTES = 32 * 1024 * 1024;
const MODULE_MUTATIONS = new Set(['modules.install', 'modules.update', 'modules.installRecommended', 'modules.updateAll', 'modules.uninstall', 'modules.importOffline', 'modules.retryCleanup', 'modules.mountDev', 'modules.unmountDev']);
const MAX_CLIPBOARD_TEXT_BYTES = 24 * 1024 * 1024;

export async function writeSystemClipboard(text, { platform = process.platform, spawnProcess = spawn, timeoutMs = 15000 } = {}) {
  if (typeof text !== 'string') throw new Error('剪贴板内容无效');
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > MAX_CLIPBOARD_TEXT_BYTES) throw new Error('剪贴板内容过大');

  let candidates;
  if (platform === 'win32') {
    const sysPs = process.env.SystemRoot
      ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : '';
    const psExe = sysPs && existsSync(sysPs) ? sysPs : 'powershell.exe';
    candidates = [[
      psExe,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-Command',
        "$ErrorActionPreference='Stop';[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false);Add-Type -AssemblyName System.Windows.Forms;$t=[Console]::In.ReadToEnd();if($t.Length -eq 0){[System.Windows.Forms.Clipboard]::Clear()}else{[System.Windows.Forms.Clipboard]::SetDataObject($t,$true,5,40)}"
      ],
      {}
    ]];
  } else if (platform === 'darwin') {
    candidates = [[
      'pbcopy',
      [],
      { env: { ...process.env, LANG: process.env.LANG || 'en_US.UTF-8', LC_CTYPE: 'UTF-8' } }
    ]];
  } else {
    candidates = [
      ['wl-copy', [], {}],
      ['xclip', ['-selection', 'clipboard'], {}],
      ['xsel', ['--clipboard', '--input'], {}]
    ];
  }

  const runCandidate = (cmd, args, extraOpts) => new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let stderr = '';
    const child = spawnProcess(cmd, args, {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
      ...extraOpts
    });
    const finish = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectPromise(err);
      else resolvePromise();
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(new Error('写入系统剪贴板超时'));
    }, timeoutMs);
    child.stderr?.on('data', chunk => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.stdin?.on('error', () => {});
    child.once('error', err => finish(err));
    child.once('close', code => {
      if (code === 0) finish(null);
      else finish(new Error(stderr.trim() || `剪贴板命令退出异常 (${cmd}, code ${code ?? 'unknown'})`));
    });
    if (child.stdin) {
      child.stdin.end(bytes);
    }
  });

  let lastError = null;
  for (const [cmd, args, extraOpts] of candidates) {
    try {
      await runCandidate(cmd, args, extraOpts);
      return;
    } catch (err) {
      lastError = err;
      if (err?.code === 'ENOENT' && candidates.length > 1) continue;
      break;
    }
  }
  throw lastError || new Error('未找到可用的系统剪贴板工具');
}

// Node's global dispatcher can capture the proxy configuration before this module runs.
// Give Undici a direct HTTP upgrade while leaving WebSocket validation and framing to it.
const loopbackWebSocketDispatcher = {
  dispatch({ origin, path, method, headers, upgrade }, handler) {
    const url = new URL(origin);
    let upgradedSocket;
    const req = httpRequest({
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port,
      path,
      method,
      headers: { ...headers, connection: 'Upgrade', upgrade },
      agent: false
    });
    req.on('error', error => handler.onError(error));
    req.on('response', res => {
      res.destroy();
      handler.onError(new Error(`WebSocket upgrade returned HTTP ${res.statusCode}`));
    });
    req.on('upgrade', (res, socket, head) => {
      upgradedSocket = socket;
      // Preserve frames that arrived in the same packet as the response headers.
      if (head.length) socket.unshift(head);
      handler.onUpgrade(res.statusCode, res.rawHeaders.map(value => Buffer.from(value, 'latin1')), socket);
    });
    handler.onConnect(reason => {
      if (upgradedSocket) upgradedSocket.destroy();
      else req.destroy(reason);
    });
    req.end();
    return true;
  }
};
async function fetchCdpJson(host, port, path, timeoutMs, signal, { leakedEnvProxy = false } = {}) {
  const cleanHost = String(host || '127.0.0.1').replace(/^\[|\]$/g, '');
  if (globalThis.fetch === nativeFetch && isLoopbackHost(host)) {
    const res = await loopbackHttpRequest({ host: cleanHost, port, path, timeoutMs, signal });
    if (!res.ok) throw new Error(`调试接口返回异常 (${res.status})`);
    return res.json();
  }
  const urlHost = cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost;
  const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetch(`http://${urlHost}:${port}${path}`, { signal: reqSignal });
    if (res.ok === false) throw new Error(`调试接口返回异常 (${res.status})`);
    return res.json();
  } catch (fetchErr) {
    if (!leakedEnvProxy || !isLoopbackHost(host) || signal?.aborted) throw fetchErr;
    try {
      const res = await loopbackHttpRequest({ host: cleanHost, port, path, timeoutMs, signal });
      if (!res.ok) throw new Error(`调试接口返回异常 (${res.status})`);
      return res.json();
    } catch {
      throw fetchErr;
    }
  }
}
const fetchCdpTargets = (host, port, timeoutMs, signal, opts) => fetchCdpJson(host, port, '/json/list', timeoutMs, signal, opts);

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), 'native-ui.js');
const HUB_TITLE_RE = /(?:(?:^| - |\(\d+\) )Antigravity(?:\s*(?:\([^)]+\)|\[[^\]]+\]))?|(?:\s|^)(?:\((?:SSH|WSL):\s*[^)]+\)|\[(?:SSH|WSL):\s*[^\]]+\]))$/;
const HUB_PATH_RE = /^\/(?:c\/[a-zA-Z0-9][\w~%+-]*|powertools|customizations|automations)(?:\/|$)/;
const SWARM_TARGET_RE = /^plugin:\/\/swarm--swarm_board-/i;
// Antigravity 2.42 internal subviews (MCP App webviews, browser-stream capture, favicons) are never ours to attach to.
const INTERNAL_SUBVIEW_RE = /^agy-(?:mcp-app|browser-stream|favicon):/i;
export const isInternalSubviewTarget = target => INTERNAL_SUBVIEW_RE.test(String(target?.url || ''));
const isLoopbackPage = target => {
  try {
    const url = new URL(target.url);
    return target.type === 'page' && (url.protocol === 'https:' || url.protocol === 'http:') && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch { return false; }
};
export const isHubTarget = target => {
  if (!isLoopbackPage(target)) return false;
  try {
    return HUB_TITLE_RE.test(target.title || '') || HUB_PATH_RE.test(new URL(target.url).pathname);
  } catch { return false; }
};
export const isSwarmTarget = target => target?.type === 'iframe' && SWARM_TARGET_RE.test(target?.url || '');

export function connectCdp(url) {
  ensureLoopbackNoProxyEnv();
  return new Promise((resolve, reject) => {
    const endpoint = new URL(url);
    const socket = endpoint.protocol === 'ws:' && isLoopbackHost(endpoint.hostname)
      ? new WebSocket(url, { dispatcher: loopbackWebSocketDispatcher })
      : new WebSocket(url);
    const pending = new Map();
    let sequence = 0;
    let lastSocketError = null;
    const listeners = new Set();
    const timeout = setTimeout(() => { socket.close(); reject(new Error('调试接口连接超时')); }, 4000);
    const close = event => {
      clearTimeout(timeout);
      let detail = '';
      if (lastSocketError) {
        const name = typeof lastSocketError.name === 'string' && lastSocketError.name && lastSocketError.name !== 'Error' ? `${lastSocketError.name}: ` : '';
        const msg = typeof lastSocketError.message === 'string' && lastSocketError.message ? lastSocketError.message : String(lastSocketError);
        detail = name + msg;
      }
      if (event?.code && event.code !== 1000) {
        const closeDetail = `code ${event.code}${event.reason ? ` ${event.reason}` : ''}`;
        detail = detail ? `${detail}; ${closeDetail}` : closeDetail;
      }
      const message = detail ? `调试接口已断开 (${detail})` : '调试接口已断开';
      const makeError = () => {
        const error = new Error(message, lastSocketError ? { cause: lastSocketError } : undefined);
        if (typeof event?.code === 'number') error.closeCode = event.code;
        return error;
      };
      reject(makeError());
      for (const p of pending.values()) { clearTimeout(p.timer); p.reject(makeError()); }
      pending.clear();
    };
    socket.addEventListener('error', event => {
      lastSocketError = event?.error || (event?.message ? new Error(event.message) : null);
      clearTimeout(timeout);
      reject(new Error('调试接口不可用', lastSocketError ? { cause: lastSocketError } : undefined));
    });
    socket.addEventListener('close', close);
    socket.addEventListener('message', event => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      const p = pending.get(message.id);
      if (p) {
        clearTimeout(p.timer); pending.delete(message.id);
        if (message.error) p.reject(new Error(message.error.message)); else p.resolve(message.result);
      } else for (const listener of listeners) listener(message);
    });
    socket.addEventListener('open', () => {
      clearTimeout(timeout);
      resolve({
        socket,
        onEvent: listener => listeners.add(listener),
        // sessionId targets a flat-mode session attached through Target.setAutoAttach on a browser connection.
        send(method, params = {}, timeout, sessionId) {
          if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('调试接口已断开'));
          return new Promise((resolve, reject) => {
            const id = ++sequence;
            const timeoutMs = timeout ?? ((['Page.captureScreenshot', 'Runtime.evaluate', 'Runtime.callFunctionOn'].includes(method) || method.startsWith('Fetch.')) ? 15000 : 5000);
            const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} 超时`)); }, timeoutMs);
            pending.set(id, { resolve, reject, timer });
            try {
              socket.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
            } catch (error) {
              clearTimeout(timer);
              pending.delete(id);
              reject(error);
            }
          });
        }
      });
    });
  });
}

export function findIdentifier(result, keys = ['conversationId', 'conversation_id', 'cascadeId', 'cascade_id']) {
  if (!result || typeof result !== 'object') return null;
  for (const key of keys) if (typeof result[key] === 'string' && result[key]) return result[key];
  for (const value of Object.values(result)) {
    if (value && typeof value === 'object') { const id = findIdentifier(value, keys); if (id) return id; }
  }
  return null;
}

const nativeDeclarations=createNativeDeclarationCache();

export const NATIVE_BUNDLE_CHUNK_CHARS = 512 * 1024;

function formatCdpException(prefix, exceptionDetails) {
  const raw = exceptionDetails?.exception?.description || exceptionDetails?.exception?.value || exceptionDetails?.text || '';
  const detail = String(raw).split(/\r?\n/, 1)[0].trim();
  return detail ? `${prefix} (${detail})` : prefix;
}

// Serialized into the renderer. Keep this function independent of host bindings.
async function readPageBundle(response, limit) {
  const { status, headers, body } = response;
  const result = {
    status,
    source: '',
    headers: {
      etag: headers.get('etag') || undefined,
      'last-modified': headers.get('last-modified') || undefined
    }
  };
  if (status !== 200) {
    body?.cancel?.().catch(() => {});
    return result;
  }
  const length = headers.get('content-length')?.trim();
  if (/^[0-9]+$/.test(length) && Number(length) > limit) {
    body?.cancel?.().catch(() => {});
    throw new Error('原生界面组件过大');
  }
  if (!body?.getReader) {
    result.source = await response.text();
    if (result.source.length > limit) throw new Error('原生界面组件过大');
    return result;
  }
  // Content-Length can describe compressed bytes. Bound the decompressed stream too.
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        reader.cancel().catch(() => {});
        throw new Error('原生界面组件过大');
      }
      result.source += decoder.decode(value, { stream: true });
    }
    result.source += decoder.decode();
    return result;
  } finally {
    reader.releaseLock();
  }
}

export async function fetchBundleFromPage(
  client,
  origin,
  reqHeaders = {},
  { chunked = false, chunkChars = NATIVE_BUNDLE_CHUNK_CHARS, maxLength = NATIVE_BUNDLE_MAX_LENGTH, timeoutMs = 25000 } = {}
) {
  // A renderer can navigate while the direct bundle request is pending.
  const bundleUrl = new URL('/main.js', origin).href;
  const fetchInit = { headers: reqHeaders, mode: 'same-origin', redirect: 'error' };
  const expression = `fetch(${JSON.stringify(bundleUrl)},${JSON.stringify(fetchInit)}).then(r=>(${readPageBundle})(r,${JSON.stringify(maxLength)}))`;
  if (!chunked) {
    const fetched = await client.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (fetched?.exceptionDetails || !fetched?.result?.value) {
      throw new Error(formatCdpException('页面上下文读取原生界面组件失败', fetched?.exceptionDetails));
    }
    return checkBundleResponse(fetched.result.value);
  }
  const deadline = performance.now() + timeoutMs;
  function remaining(cap = 15000) {
    const ms = deadline - performance.now();
    if (ms <= 0) throw new Error('读取原生界面组件超时');
    return Math.min(cap, ms);
  }
  const fetched = await client.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: false
  }, remaining());
  if (fetched?.exceptionDetails) {
    throw new Error(formatCdpException('页面上下文读取原生界面组件失败', fetched.exceptionDetails));
  }
  const objectId = fetched?.result?.objectId;
  if (!objectId) throw new Error('页面上下文读取原生界面组件失败');
  try {
    const metaRes = await client.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function(){return{status:this.status,headers:this.headers,length:typeof this.source==="string"?this.source.length:-1};}',
      returnByValue: true
    }, remaining());
    remaining();
    if (metaRes?.exceptionDetails || !metaRes?.result?.value || typeof metaRes.result.value !== 'object') {
      throw new Error(formatCdpException('页面上下文读取原生界面组件失败', metaRes?.exceptionDetails));
    }
    const meta = checkBundleResponse(metaRes.result.value);
    const status = meta.status;
    const headers = meta.headers && typeof meta.headers === 'object' ? meta.headers : {};
    const totalLength = meta.length;
    if (status === 304) return { status: 304, headers, source: '' };
    if (!Number.isInteger(totalLength) || totalLength < 0) throw new Error('页面上下文读取原生界面组件失败');
    if (totalLength > maxLength) throw new Error('原生界面组件过大');
    if (totalLength === 0) return { status: 200, headers, source: '' };
    const parts = [];
    let start = 0;
    while (start < totalLength) {
      const step = Number.isInteger(chunkChars) && chunkChars > 0 ? chunkChars : NATIVE_BUNDLE_CHUNK_CHARS;
      const end = Math.min(start + step, totalLength);
      const expectedLen = end - start;
      const chunkRes = await client.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function(s,e){if(e>s&&e<this.source.length){const a=this.source.charCodeAt(e-1),b=this.source.charCodeAt(e);if(a>=0xD800&&a<=0xDBFF&&b>=0xDC00&&b<=0xDFFF)e+=1;}return this.source.slice(s,e);}',
        arguments: [{ value: start }, { value: end }],
        returnByValue: true
      }, remaining());
      remaining();
      if (chunkRes?.exceptionDetails || typeof chunkRes?.result?.value !== 'string') {
        throw new Error(formatCdpException('页面上下文读取原生界面组件失败', chunkRes?.exceptionDetails));
      }
      const chunk = chunkRes.result.value;
      const lastTwo = chunk.length >= 2 ? [chunk.charCodeAt(chunk.length - 2), chunk.charCodeAt(chunk.length - 1)] : null;
      const endsWithSurrogatePair = Boolean(lastTwo && lastTwo[0] >= 0xD800 && lastTwo[0] <= 0xDBFF && lastTwo[1] >= 0xDC00 && lastTwo[1] <= 0xDFFF);
      const validLength = chunk.length === expectedLen || (end < totalLength && chunk.length === expectedLen + 1 && endsWithSurrogatePair);
      if (!validLength) throw new Error(`页面上下文读取原生界面组件失败 (分块长度不匹配: 期望 ${expectedLen}，实际 ${chunk.length})`);
      parts.push(chunk);
      start += chunk.length;
    }
    const source = parts.join('');
    if (source.length !== totalLength) throw new Error('页面上下文读取原生界面组件失败');
    return { status: 200, headers, source };
  } finally {
    await client.send('Runtime.releaseObject', { objectId }, Math.min(5000, Math.max(1, deadline - performance.now()))).catch(() => {});
  }
}
const pluginVersion=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;

const pluginRootDir = resolve(dirname(scriptPath), '..');

const CLIENT_STAGES = ['early', 'panels', 'late'];
function readModuleManifest(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'module.json'), 'utf8')); } catch { return null; }
}

function moduleSyntaxError(source) {
  try { new Function(source); return null; } catch (error) { return error; }
}

// Check the window files before committing a service update. The renderer
// still isolates load-time exceptions in individual plugin scripts.
function validateWindowFiles(dir, manifest) {
  for (const field of ['clientScripts', 'clientHelpers', 'inlineModuleScripts']) {
    for (const file of manifest?.[field] || []) {
      const source = readFileSync(join(dir, file), 'utf8');
      const script = field === 'clientScripts' ? source : unwrapClientHelper(source);
      const error = moduleSyntaxError(script);
      if (error) throw new Error(`${file}: ${error.message}`);
    }
  }
}

function unwrapClientHelper(source) {
  return source.replaceAll('export function', 'function').replaceAll('export const ', 'const ');
}

// Each module's client code is checked and wrapped on its own, so one module's syntax error or
// load-time throw is logged with its id instead of taking down the whole injected UI.
function moduleClientCode(moduleId, name, source, { wrap = true } = {}) {
  const label = JSON.stringify(`[agy-max] module "${moduleId}" client script ${name} failed`);
  const syntaxError = moduleSyntaxError(source);
  if (syntaxError) return `console.error(${label},${JSON.stringify(String(syntaxError.message || syntaxError))});`;
  return wrap ? `try{\n${source}\n}catch(error){console.error(${label},error);}` : source;
}

const defaultReadFileSync = readFileSync;
let nativeScriptsCache = null;
function scriptFileStamp(filePath) {
  try {
    const s = statSync(filePath);
    return `${filePath}:${s.mtimeMs}:${s.size}:${s.ctimeMs}:${s.ino || 0}`;
  } catch {
    return `${filePath}:missing`;
  }
}

function readNativeScripts({ activeModules = [], resolveModuleDir = null } = {}) {
  const activeSet = new Set(Array.isArray(activeModules) ? activeModules : []);
  const activeList = [...activeSet];
  const activeSorted = [...activeSet].sort();
  const plugins = [];
  for (const id of activeList) {
    const dir = typeof resolveModuleDir === 'function' ? resolveModuleDir(id) : '';
    const manifest = dir ? readModuleManifest(dir) : null;
    if (manifest?.id === id) plugins.push({ id, dir, manifest, order: Number.isFinite(manifest.clientOrder) ? manifest.clientOrder : Number.isFinite(manifest.order) ? manifest.order : 100 });
  }
  const list = key => plugin => (Array.isArray(plugin.manifest[key]) ? plugin.manifest[key] : []).filter(name => typeof name === 'string');
  const helperPairs = [];
  const seenHelpers = new Set();
  for (const plugin of plugins) {
    for (const name of list('coreClientHelpers')(plugin)) {
      if (!PUBLIC_CORE_CLIENT_HELPERS.includes(name) || seenHelpers.has(name)) continue;
      seenHelpers.add(name);
      helperPairs.push([plugin.id, name, join(dirname(scriptPath), name)]);
    }
    for (const name of list('clientHelpers')(plugin)) {
      if (seenHelpers.has(name)) continue;
      seenHelpers.add(name);
      helperPairs.push([plugin.id, name, join(plugin.dir, name)]);
    }
  }
  const bindingPaths = [
    join(dirname(scriptPath), 'native-bindings.js'),
    join(pluginRootDir, 'packages', 'core', 'client-bus.js')
  ];
  const inlinePairs = plugins.flatMap(plugin => list('inlineModuleScripts')(plugin).map(name => [plugin.id, name, join(plugin.dir, name)]));
  // Each plugin places its window scripts in one of three slots between the core scripts.
  const stagePairs = Object.fromEntries(CLIENT_STAGES.map(stage => [stage, []]));
  for (const plugin of [...plugins].sort((a, b) => a.order - b.order)) {
    const overrides = plugin.manifest.clientStages && typeof plugin.manifest.clientStages === 'object' ? plugin.manifest.clientStages : {};
    for (const name of list('clientScripts')(plugin)) {
      const stage = CLIENT_STAGES.includes(overrides[name]) ? overrides[name] : CLIENT_STAGES.includes(plugin.manifest.clientStage) ? plugin.manifest.clientStage : 'late';
      stagePairs[stage].push([plugin.id, name, join(plugin.dir, name)]);
    }
  }
  const fixedPaths = [
    join(dirname(scriptPath), 'native-client.js'),
    join(dirname(scriptPath), 'mobile-link', 'mobile-client.js'),
    join(dirname(scriptPath), 'prism-panels.js'),
    join(dirname(scriptPath), 'native-panels.js'),
    join(dirname(scriptPath), 'mobile-link', 'mobile-link.js'),
    join(dirname(scriptPath), 'native-ui.js')
  ];
  const logoPath = join(pluginRootDir, 'assets', 'logo.svg');
  const allPaths = [
    ...plugins.map(plugin => join(plugin.dir, 'module.json')),
    ...helperPairs.map(x => x[2]),
    ...bindingPaths,
    ...inlinePairs.map(x => x[2]),
    ...fixedPaths,
    ...CLIENT_STAGES.flatMap(stage => stagePairs[stage].map(x => x[2])),
    logoPath
  ];
  const canUseScriptsCache = readFileSync === defaultReadFileSync;
  const cacheStamp = canUseScriptsCache ? `${activeList.join(',')}|${allPaths.map(scriptFileStamp).join('|')}` : '';
  if (canUseScriptsCache && nativeScriptsCache && nativeScriptsCache.stamp === cacheStamp) {
    return nativeScriptsCache.value;
  }

  let logoUrl = '';
  try {
    const rawLogo = readFileSync(logoPath, 'utf8').replace('viewBox="0 0 128 128"', 'viewBox="11 11 106 106"');
    logoUrl = `data:image/svg+xml;base64,${Buffer.from(rawLogo, 'utf8').toString('base64')}`;
  } catch {}

  // A missing or unreadable plugin file is logged with its plugin id instead of breaking the whole UI.
  const readPluginFile = (modId, name, filePath) => {
    try { return readFileSync(filePath, 'utf8'); }
    catch (error) { return `console.error(${JSON.stringify(`[agy-max] module "${modId}" client script ${name} failed`)},${JSON.stringify(String(error?.message || error))});`; }
  };
  const helpers = helperPairs
    .map(([modId, name, filePath]) => moduleClientCode(modId, name, unwrapClientHelper(readPluginFile(modId, name, filePath)), { wrap: false }))
    .join('\n');
  const bindings = bindingPaths.map(p => readFileSync(p, 'utf8')).join('\n');
  const inlineModuleParts = inlinePairs
    .map(([modId, inl, filePath]) => moduleClientCode(modId, inl, unwrapClientHelper(readPluginFile(modId, inl, filePath)), { wrap: false }));
  const renderPairs = pairs => pairs.map(([id, name, filePath]) => moduleClientCode(id, name, readPluginFile(id, name, filePath)));
  const orderedScripts = [
    readFileSync(fixedPaths[0], 'utf8'),
    readFileSync(fixedPaths[1], 'utf8'),
    ...renderPairs(stagePairs.early),
    readFileSync(fixedPaths[2], 'utf8'),
    ...renderPairs(stagePairs.panels),
    readFileSync(fixedPaths[3], 'utf8'),
    ...renderPairs(stagePairs.late),
    readFileSync(fixedPaths[4], 'utf8'),
    readFileSync(fixedPaths[5], 'utf8')
  ];
  const scripts = [...inlineModuleParts, ...orderedScripts].join('\n');
  const buildHash = createHash('sha256').update(JSON.stringify([activeSorted, currentDefaults(), helpers, bindings, scripts, logoUrl])).digest('hex').slice(0, 12);
  const value = { helpers, bindings, scripts, buildHash, activeList, logoUrl };
  if (canUseScriptsCache) nativeScriptsCache = { stamp: cacheStamp, value };
  return value;
}

export function nativeSource(origin, declaredNames = [], { initialGlobals = null, staleGlobals = [], clientTeardown = [], remote = null, activeModules = [], modulesCatalog = null, resolveModuleDir = null, initialSettings = createSettingsStore().get() } = {}) {
  const aliases=['B','HC','IC','JC','KC','GC','Uy','XP','UP','TP','VP','dq','k0','Sy','kT','lT','mT','nT','um','HU','I','tc','Wb','IJ','LN','VD','Wz','YF','MUa','Gy','Shd'];
  const { helpers, bindings, scripts, buildHash, activeList, logoUrl } = readNativeScripts({ activeModules, resolveModuleDir });
  // Plugins contribute window globals through the 'window.initialState' hook; only plain identifiers are injected.
  const globalLines = Object.entries(initialGlobals && typeof initialGlobals === 'object' ? initialGlobals : {})
    .filter(([name]) => /^[A-Za-z_$][\w$]*$/.test(name))
    .map(([name, value]) => `globalThis.${name}=${JSON.stringify(value)};`)
    .join('\n');
  const remoteWindow = remote && typeof remote === 'object' && remote.remote ? { kind: String(remote.kind || 'remote'), host: String(remote.host || '') } : null;
  const teardownLines = (Array.isArray(clientTeardown) ? clientTeardown : []).filter(expr => typeof expr === 'string').map(expr => `try{${expr}}catch{}`).join('\n');
  const staleList = (Array.isArray(staleGlobals) ? staleGlobals : []).filter(name => /^[A-Za-z_$][\w$]*$/.test(name));
  return `if(location.origin===${JSON.stringify(origin)} && window===window.top && (globalThis.__agyPowertools?.version!==${JSON.stringify(pluginVersion)}||globalThis.__agyPowertools?.buildHash!==${JSON.stringify(buildHash)}||globalThis.__agyPowertools?.status?.healthy===false) && !globalThis.__agyNativeBootPending){
globalThis.__agyNativeBuildHash=${JSON.stringify(buildHash)};
globalThis.__agyInstalledModules=${JSON.stringify(activeList)};
globalThis.__agyInitialModulesCatalog=${JSON.stringify(Array.isArray(modulesCatalog) ? modulesCatalog : null)};
globalThis.__agyNativeDefaults=${JSON.stringify(currentDefaults())};
globalThis.__agyInitialSettings=${JSON.stringify(initialSettings)};
${globalLines}
globalThis.__agyProject=${JSON.stringify({ ...projectInfo(), version:pluginVersion })};
globalThis.__agyLogoUrl=${JSON.stringify(logoUrl)};
(()=>{${helpers}
globalThis.__agyToZhTw=typeof toZhTw==='function'?toZhTw:(s=>s);
globalThis.__agyDashboard=typeof modelIdentity==='function'?{modelIdentity,modelDisplayName,timestampToMs,requestQuotaPoolKey,resolveWeeklyQuotaWindow,dateRange,summarizeRequests,subscriptionIdentity,normalizeCacheModelKey,buildModelCacheTtlMap,calibrateModelCacheTtl,attributeCacheDrop,annotateCacheDrops,cacheObservation,evaluateCacheKeepAliveState,evaluateTurnAlignedCompaction,LARGE_INLINE_LOG_TOKENS,verifyKeepAlivePingResult,isLowQuotaForKeepAlive,distributionModels,annotateCacheAnomalies,classifyRetryReason,isTransientEligibilityError,trackStall,newErrorSince}:null;
globalThis.__agyAccounts=typeof quotaGroupMeta==='function'?{quotaGroupMeta,resolveModelQuotaGroup,accountBucketStatus,summarizeAccountQuota,formatRelativeTime,formatResetCountdown,formatCompactCountdown,accountInitials,sanitizeAccountTier,resolveCurrentAccount,lowQuotaAlerts,mergeQuotaGroupsByWindow,createQuotaScopeGuard,shouldSyncQuotaSummary}:null;})();
${bindings}
globalThis.__agyNativeBootPending=true;
(()=>{
let retries=0;
// A remote window downloads its ~14 MB UI through the tunnel: wait longer and say why it is blank.
const remoteWin=${JSON.stringify(remoteWindow)};
const sshWin=Boolean(remoteWin);
const deadline=Date.now()+(sshWin?135000:15000);
let loading=null;
function showLoading(){
  if(loading||!sshWin||!document.body)return;
  const zh=/^zh/.test(globalThis.__agyInitialSettings?.language||'');
  const say=host=>zh?'正在通过 SSH 加载'+(host?' '+host+' ':'服务器')+'的界面…':'Loading the '+(host||'server')+' UI over SSH…';
  loading=document.createElement('div');
  loading.setAttribute('data-agy-ssh-loading','');
  loading.style.cssText='position:fixed;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;font:13px -apple-system,system-ui,sans-serif;color:#8a8a8a;z-index:2147483646';
  loading.textContent=say(remoteWin?.host||'');
  document.body.appendChild(loading);
}
const ver=globalThis.__agyProject.version;
const hash=globalThis.__agyNativeBuildHash;
function recordCompatError(message,hard){
  const same=globalThis.__agyCompatibilityErrorVersion===ver&&globalThis.__agyCompatibilityErrorBuildHash===hash;
  const count=(same&&Number.isInteger(globalThis.__agyCompatibilityErrorCount)?globalThis.__agyCompatibilityErrorCount:0)+1;
  globalThis.__agyCompatibilityError=message;
  // Still running the closure-wrapped /main.js: no native binding is reachable, so a reload fixes it and an update does not.
  globalThis.__agyCompatibilityNeedsReload=String(message).startsWith('Antigravity compatibility:')&&!globalThis.__agyWorkbenchUnwrapped;
  globalThis.__agyCompatibilityErrorVersion=ver;
  globalThis.__agyCompatibilityErrorBuildHash=hash;
  globalThis.__agyCompatibilityErrorCount=count;
  globalThis.__agyCompatibilityBlocked=Boolean(hard||count>=3);
  if(globalThis.__agyCompatibilityBlocked&&typeof globalThis.__agyPowertoolsHost==='function'){
    const clientVersion=typeof navigator==='object'?(String(navigator?.userAgent||'').match(/Antigravity\\/([0-9.]+)/)?.[1]||''):'';
    try{globalThis.__agyPowertoolsHost(JSON.stringify({id:-Math.floor(Math.random()*1e9+1),method:'native.compatBlocked',error:message,clientVersion,needsReload:globalThis.__agyCompatibilityNeedsReload}));}catch{}
  }
}
function clearCompatError(){
  delete globalThis.__agyCompatibilityError;
  delete globalThis.__agyCompatibilityNeedsReload;
  delete globalThis.__agyCompatibilityErrorVersion;
  delete globalThis.__agyCompatibilityErrorBuildHash;
  delete globalThis.__agyCompatibilityErrorCount;
  delete globalThis.__agyCompatibilityBlocked;
  try{globalThis.__agyCompatNotice?.dispose?.();}catch{}
}
function boot(){
  const missing=[];
  if(!document.head)missing.push('document.head');
  if(!document.body)missing.push('document.body');
  if(typeof globalThis.ReactDOM?.createRoot!=='function')missing.push('ReactDOM.createRoot');
  if(typeof globalThis.createFileRoute!=='function')missing.push('createFileRoute');
  if(!document.getElementById?.('root')?.firstElementChild){missing.push('DOM #root');showLoading();}
  if(missing.length){
    if(retries++<(sshWin?1350:150)&&Date.now()<deadline){setTimeout(boot,100);return;}
    loading?.remove();
    delete globalThis.__agyNativeBootPending;
    recordCompatError('Missing host bindings: '+missing.join(', '),false);
    console.error(globalThis.__agyCompatibilityError);
    return;
  }
  loading?.remove();
  try {
    globalThis.__agyPowertools?.dispose();
    ${teardownLines}
    for(const key of ${JSON.stringify(staleList)}){try{delete globalThis[key];}catch{}}
    const resolved=globalThis.__agyResolveNativeBindings(${JSON.stringify(declaredNames)});
    globalThis.__agyNativeBindings=resolved.bindings;
    globalThis.__agyNativeBindingNames=resolved.names;
    clearCompatError();
    (function({${aliases.join(',')}}){
${scripts}
    })(resolved.bindings);
  } catch(error) {
    const msg=error?.message||String(error);
    recordCompatError(msg,msg.startsWith('Antigravity compatibility:'));
    console.error(error);
  } finally {
    delete globalThis.__agyNativeBootPending;
  }
}
boot();
})();
}`;
}

const isTransientTimeoutError = error => {
  const name = error?.name || '';
  const code = error?.code || error?.cause?.code || '';
  return name === 'TimeoutError' || name === 'AbortError' || code === 'ABORT_ERR' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT';
};

// Detect inherited proxy-enabling Node flags and sanitize loopback poll diagnostics
// (adapted from WhiteBr1ck/agy-powertools #649, MIT).
export function detectLeakedEnvProxyConfig(env = process.env) {
  const reasons = [];
  const nodeOptions = typeof env?.NODE_OPTIONS === 'string' ? env.NODE_OPTIONS : '';
  if (/(?:^|\s)--use-env-proxy(?:=[^\s]*)?(?=\s|$)/.test(nodeOptions)) {
    reasons.push('NODE_OPTIONS=--use-env-proxy');
  }
  if (String(env?.NODE_USE_ENV_PROXY ?? '').trim() === '1') {
    reasons.push('NODE_USE_ENV_PROXY=1');
  }
  return reasons;
}

const COMPAT_ERROR_MAX_CHARS = 500;

export function sanitizeCompatError(value) {
  return typeof value === 'string' ? redactSensitiveText(value).slice(0, COMPAT_ERROR_MAX_CHARS) : '';
}

export function sanitizePollError(error) {
  if (!error) return '';
  const cause = error?.cause && typeof error.cause === 'object' ? error.cause : null;
  const firstSubError = Array.isArray(cause?.errors)
    ? cause.errors.find(item => item && (item.message || item.code))
    : null;
  const code = String(error?.code || cause?.code || firstSubError?.code || '').trim();
  const rawMessage = typeof error?.message === 'string' && error.message.trim()
    ? error.message.trim()
    : (typeof error === 'string' ? error.trim() : '');
  const causeMessage = typeof cause?.message === 'string' && cause.message.trim()
    ? cause.message.trim()
    : (typeof firstSubError?.message === 'string' ? firstSubError.message.trim() : '');
  let text = (!rawMessage || /^fetch failed$/i.test(rawMessage)) && causeMessage
    ? causeMessage
    : rawMessage;
  if (!text) text = String(error?.name || code || 'unknown error');
  text = text.split(/\r?\n/, 1)[0].trim();
  text = text.replace(/,\s*(?:open|stat|lstat|access|read|scandir)\s+['"][^'"]*['"]\s*$/i, '');
  text = redactSensitiveText(text);
  text = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s?#"'`<>]+)[?#][^\s"'`<>]*/gi, '$1');
  text = text
    .replace(/\b[A-Za-z]:[\\/][^\s"'`,;)]+/g, '<path>')
    .replace(/\\\\[^\s\\]+\\[^\s"'`,;)]+/g, '<path>')
    .replace(/(^|[\s(['"])(\/(?:Users|home|var|tmp|opt|etc|private|mnt|Volumes|root|Library|Applications|System)\/[^\s"'`,;)]+)/g, '$1<path>');
  if (code && !text.includes(code)) {
    text = `${code}: ${text}`;
  } else if (!code && error?.name && error.name !== 'Error' && error.name !== 'TypeError' && !text.startsWith(error.name)) {
    text = `${error.name}: ${text}`;
  }
  text = redactSensitiveText(text).replace(/\s+/g, ' ').trim();
  if (text.length > 200) text = `${text.slice(0, 197)}...`;
  return text;
}

async function forEachTarget(targets, visit) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(targets.length, 4) }, async () => {
    while (next < targets.length) await visit(targets[next++]);
  }));
}

// The inspector's status callback projects the legacy fields. Publish the latest
// diagnostics separately so its in-process Web UI can include them in the response.
export let nativeMountDiagnostics;

export function startNativeIntegration({ parseSessionData, portFile, dataDir: dataDirOverride, settings: settingsOverride, onStatus = console.log, onMissingDebugPort, onDebugPortReady, onCompatibilityError, onCompatibilityRecovered, connect=connectCdp,discover=nativeDeclarations, remoteTelemetry, marketplaceTranslator, vault, wsl = isWslEnvironment(), createCdpBridge = createWslCdpBridge, moduleRegistryOverride = null, env = process.env, checkUpdates = checkForUpdates, installUpdate = startUpdate, getUpdateStatus = null }) {
  const paths = installationPaths();
  const dataDir = dataDirOverride || paths.data;
  const settings = settingsOverride || createSettingsStore(dataDir);
  const appDir = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
  let wslBridge = null, usingWslBridge = false;
  let relaunchPendingUntil = 0;
  const triggerRelaunch = (options = undefined) => {
    if (Date.now() < relaunchPendingUntil) throw new Error('正在重启 Antigravity，请稍候');
    const res = scheduleRelaunchWithDebugPort({ dataDir, home: paths.home, ...(options || {}) });
    relaunchPendingUntil = Date.now() + 10000;
    return res;
  };
  const activePortFile = devToolsPortFile({portFile});
  const clients = new Map();
  const extraClients = new Map(); // targetId -> { client, endpoint, dispose, sync } injected by plugins for extra targets
  const unwrapReloadedTargets = new Map(); // `${targetId}:${origin}` -> unwrap reloads tried
  let stopped = false, polling = false, lastStatus = '', lastLoggedCompatKey = '', debugPortReached = false, lastPollError = null, lastPageTargets = [];
  const leakedEnvProxy = detectLeakedEnvProxyConfig(env);
  if (leakedEnvProxy.length > 0) {
    onStatus(`[native-ui] 检测到环境变量 ${leakedEnvProxy.join(', ')}，本机回环 CDP 与组件请求可能受环境代理影响，已启用本机直连回退`);
  }
  let portReachable = false, matchedTargets = 0, mountErrors = new Map(), publishedDiagnostics;
  const stopController = new AbortController();
  let activePoll = null;
  const pendingProbes = new Set();
  const closedClients = new WeakSet();
  const closeClientSocket = client => {
    if (!client) return;
    pendingProbes.delete(client);
    if (closedClients.has(client)) return;
    closedClients.add(client);
    try { client.socket?.close?.(); } catch {}
  };
  const closeWslBridge = async () => {
    const bridge = wslBridge;
    wslBridge = null;
    usingWslBridge = false;
    if (!bridge) return;
    try { await bridge.close?.(); } catch {}
  };
  const status = message => { if (message !== lastStatus) { lastStatus = message; onStatus(`[native-ui] ${message}`); } };
  const COMPAT_CLIENT_VERSION_RE = /^[0-9.]{1,32}$/;
  const sanitizeCompatClientVersion = value => {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    return COMPAT_CLIENT_VERSION_RE.test(trimmed) ? trimmed : '';
  };
  let latestUpdateCheckSnapshot = { status: 'idle', version: '', releaseUrl: '', canInstall: false, checkedAtMs: 0 };
  const recordUpdateCheckSnapshot = snap => {
    if (!snap || typeof snap !== 'object') return;
    latestUpdateCheckSnapshot = {
      status: String(snap.status || 'idle'),
      version: String(snap.version || ''),
      releaseUrl: typeof snap.releaseUrl === 'string' ? snap.releaseUrl : '',
      canInstall: snap.canInstall === true,
      checkedAtMs: Number(snap.checkedAtMs) || Date.now()
    };
  };
  const resolveUpdateStatus = async () => {
    if (typeof getUpdateStatus === 'function') return await getUpdateStatus(paths.home);
    let scheduled = false;
    try { scheduled = Boolean((await reconcileInstallRecovery(paths.home))?.scheduled); } catch {}
    return updateStatus(paths.home, { recoveryScheduled: scheduled });
  };
  const buildCompatNoticePayload = (client, curSettings, snapshot, updateStateValue) => {
    const info = client?.compatBlockedInfo || {};
    const error = sanitizeCompatError(typeof info.error === 'string' ? info.error : '');
    const clientVersion = sanitizeCompatClientVersion(info.clientVersion) || sanitizeCompatClientVersion(client?.clientVersion);
    const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
    const st = updateStateValue && typeof updateStateValue === 'object' ? updateStateValue : null;
    return {
      pluginVersion,
      clientVersion,
      compatibilityError: error,
      needsReload: info.needsReload === true,
      language: curSettings?.language || 'zh-CN',
      updateCheck: {
        status: snap.status || 'idle',
        version: snap.version || '',
        releaseUrl: snap.releaseUrl || '',
        canInstall: snap.canInstall === true,
        checkedAtMs: snap.checkedAtMs || 0
      },
      updateState: st ? {
        status: st.status || 'idle',
        version: st.version || '',
        error: st.error || '',
        at: st.at || 0
      } : null
    };
  };
  const compatNoticeSignature = payload => JSON.stringify(payload);
  const syncCompatNoticeOnClient = async (client, payload) => {
    const opts = client?.origin ? { origin: client.origin } : {};
    if (client?.compatNoticeInstalled) {
      const quick = await client.send('Runtime.evaluate', {
        expression: compatNoticeSyncExpression(payload, opts),
        returnByValue: true
      });
      if (quick?.exceptionDetails) throw new Error(formatCdpException('兼容提示注入失败', quick.exceptionDetails));
      const quickValue = quick?.result?.value;
      if (quickValue !== undefined && quickValue !== false) return quickValue;
      client.compatNoticeInstalled = false;
    }
    const response = await client.send('Runtime.evaluate', {
      expression: compatNoticeExpression(payload, opts),
      returnByValue: true
    });
    if (response?.exceptionDetails) throw new Error(formatCdpException('兼容提示注入失败', response.exceptionDetails));
    const value = response?.result?.value;
    if (value === true) client.compatNoticeInstalled = true;
    return value;
  };

  const bus = createHookBus();
  const releaseCoreMobileLinkSettings = registerPluginSettings(CORE_MOBILE_LINK_SETTINGS);
  const loadedModules = new Map();
  let coreMobileLinkPromise = null;
  let syncingModules = null;
  let pendingModuleReplies = 0, reloadAfterModuleChange = false;

  // Cross-plugin services: a loaded plugin publishes an in-process API under a neutral name; others use it.
  const services = new Map(); // name -> { value, owner }
  function provideService(moduleId, name, value) {
    if (typeof name !== 'string' || !name) throw new Error('Invalid service name');
    services.set(name, { value, owner: moduleId });
    return () => { if (services.get(name)?.value === value) services.delete(name); };
  }
  const useService = name => services.get(name)?.value ?? null;
  if (remoteTelemetry) services.set('remote', { value: remoteTelemetry, owner: '' });

  async function sendToEveryWindow(method, params = {}, timeout) {
    const all = [...clients.values(), ...[...extraClients.values()].map(entry => entry.client)];
    const settled = await Promise.allSettled(all.map(client => client.send(method, params, timeout)));
    return settled.filter(r => r.status === 'fulfilled').length;
  }

  async function collectAllTargetsGarbage() {
    const connected = [...clients.values(), ...[...extraClients.values()].map(entry => entry.client)];
    const seenEndpoints = new Set(connected.map(c => c.endpoint).filter(Boolean));
    const settled = await Promise.allSettled(connected.map(async client => {
      await client.send('Memory.simulatePressureNotification', { level: 'critical' }, 3000).catch(() => {});
      await client.send('HeapProfiler.collectGarbage', {}, 10000);
    }));
    let cleaned = settled.filter(r => r.status === 'fulfilled').length;

    if (!stopped && portReachable) {
      try {
        const lines = readFileSync(activePortFile, 'utf8').split(/\r?\n/);
        const port = Number(lines[0]);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) {
          let epHost = '127.0.0.1', epPort = port;
          if (usingWslBridge && wslBridge) {
            const ep = await wslBridge.endpointFor(port);
            epHost = ep.host;
            epPort = ep.port;
          }
          let browserWs = '';
          try {
            const ver = await fetchCdpJson(epHost, epPort, '/json/version', 1500);
            if (typeof ver?.webSocketDebuggerUrl === 'string') {
              browserWs = usingWslBridge && wslBridge
                ? (wslBridge.rewriteTargets([{ webSocketDebuggerUrl: ver.webSocketDebuggerUrl }], port)[0]?.webSocketDebuggerUrl || '')
                : ver.webSocketDebuggerUrl;
            }
          } catch {}
          if (!browserWs && lines[1]?.trim().startsWith('/devtools/browser/')) {
            const urlHost = epHost.includes(':') && !epHost.startsWith('[') ? `[${epHost}]` : epHost;
            browserWs = `ws://${urlHost}:${epPort}${lines[1].trim()}`;
          }
          if (browserWs && !seenEndpoints.has(browserWs)) {
            let browserClient = null;
            try {
              browserClient = await connect(browserWs);
              await browserClient.send('Memory.simulatePressureNotification', { level: 'critical' }, 3000).catch(() => {});
            } catch {} finally {
              try { browserClient?.socket?.close?.(); } catch {}
            }
          }

          let rawTargets = await fetchCdpTargets(epHost, epPort, 1500).catch(() => null);
          if (Array.isArray(rawTargets) && usingWslBridge && wslBridge) {
            rawTargets = wslBridge.rewriteTargets(rawTargets, port);
          }
          if (Array.isArray(rawTargets)) {
            const extras = rawTargets
              .filter(t => t?.webSocketDebuggerUrl
                && !seenEndpoints.has(t.webSocketDebuggerUrl)
                && (t.type === 'page' || t.type === 'webview' || t.type === 'iframe'))
              .slice(0, 8);
            await forEachTarget(extras, async t => {
              seenEndpoints.add(t.webSocketDebuggerUrl);
              let tmpClient = null;
              try {
                tmpClient = await connect(t.webSocketDebuggerUrl);
                await tmpClient.send('Runtime.discardConsoleEntries', {}, 2000).catch(() => {});
                await tmpClient.send('Memory.simulatePressureNotification', { level: 'critical' }, 3000).catch(() => {});
                await tmpClient.send('HeapProfiler.collectGarbage', {}, 8000);
                cleaned++;
              } catch {} finally {
                try { tmpClient?.socket?.close?.(); } catch {}
              }
            });
          }
        }
      } catch {}
    }
    try { globalThis.gc?.(); } catch {}
    return cleaned;
  }

  const moduleRegistry = moduleRegistryOverride || createModuleRegistry({
    home: paths.home,
    pluginRoot: pluginRootDir,
    installedPluginDir: paths.installed,
    dataDir,
    settingsStore: settings,
    defaultSettings: DEFAULT_SETTINGS,
    version: pluginVersion,
    pluginsUrl: projectInfo()?.pluginsUrl || '',
    // The sidecar runs with NODE_USE_ENV_PROXY=0, so a bare fetch would ignore every proxy the user has.
    fetcher: createProxyFetcher({ home: paths.home, dataDir }),
    syncIntegrations: resolve(paths.installed) === pluginRootDir && existsSync(join(paths.installed, 'plugin.json')),
    stopModule: (id, options) => stopModule(id, options)
  });

  const coreCtx = {
    home: paths.home,
    pluginRoot: pluginRootDir,
    coreLibDir: dirname(scriptPath),
    dataDir,
    appDir,
    settings,
    // A plugin (e.g. the SSH host feature) publishes the remote bridge under this service name.
    get remote() { return useService('remote'); },
    use: useService,
    log: message => status(message),
    // Source of a public core client helper for plugins that inject it into their own targets.
    coreClientHelper: name => PUBLIC_CORE_CLIENT_HELPERS.includes(name) ? readFileSync(join(dirname(scriptPath), name), 'utf8') : '',
    parseSessionData,
    marketplaceTranslator,
    vault,
    triggerRelaunch,
    isRelaunchPending: () => Date.now() < relaunchPendingUntil,
    localLanguageServerBusy: async () => {
      if (stopped || !portReachable || clients.size !== matchedTargets) return null;
      const local = [...clients].filter(([, client]) => !client.windowClass?.remote);
      if (!local.length) return null;
      const states = await Promise.all(local.map(async ([, client]) => {
        try {
          const result = await client.send('Runtime.evaluate', {
            expression: 'globalThis.__agyNativeAdapter?.languageServerBusy?.()',
            returnByValue: true
          }, 2000);
          return result?.result?.value;
        } catch { return null; }
      }));
      if (states.includes(true)) return true;
      if (stopped || !portReachable || clients.size !== matchedTargets
        || local.some(([id, client]) => clients.get(id) !== client)) return null;
      return states.every(state => state === false) ? false : null;
    },
    // Signed packages of the active store plugins, e.g. for installing the same plugins on an SSH host.
    pluginBundles: () => moduleRegistry.listModules()
      .filter(mod => mod.active && mod.source === 'store')
      .map(mod => ({ id: mod.id, version: mod.installedVersion, bytes: moduleRegistry.bundleBytes?.(mod.id) || null }))
      .filter(entry => entry.bytes),
    discardConsoleEntries: () => sendToEveryWindow('Runtime.discardConsoleEntries'),
    collectGarbage: () => collectAllTargetsGarbage(),
    hubWindows: {
      list: () => [...clients.entries()].map(([targetId, c]) => ({
        targetId,
        sshHost: c.windowClass?.host || '',
        sshKind: c.windowClass?.kind || '',
        origin: c.origin || ''
      })),
      evalIn: async (targetId, expression, { awaitPromise = true, timeout } = {}) => {
        const c = clients.get(targetId);
        if (!c) throw new Error('目标窗口未连接或已关闭');
        const res = await c.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, timeout);
        if (res?.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || '页面执行失败');
        return res?.result?.value;
      },
      callIn: async (targetId, functionDeclaration, args = [], { awaitPromise = true, timeout } = {}) => {
        const c = clients.get(targetId);
        if (!c) throw new Error('目标窗口未连接或已关闭');
        const gRes = await c.send('Runtime.evaluate', { expression: 'globalThis', returnByValue: false, objectGroup: 'agy-mobile-call' }, timeout);
        const objectId = gRes?.result?.objectId;
        if (!objectId) throw new Error('目标窗口上下文不可用');
        try {
          const res = await c.send('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration,
            arguments: [{ value: JSON.stringify(Array.isArray(args) ? args : []) }],
            awaitPromise,
            returnByValue: true
          }, timeout);
          if (res?.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || '页面执行失败');
          return res?.result?.value;
        } finally {
          void c.send('Runtime.releaseObject', { objectId }).catch(() => {});
        }
      },
      cdpSend: async (targetId, method, params = {}) => {
        const c = clients.get(targetId);
        if (!c) throw new Error('目标窗口未连接或已关闭');
        return c.send(method, params);
      },
      pollNow: () => poll()
    }
  };

  // Each loaded plugin instance gets its own scope: what it registers is released when that instance unloads,
  // and callbacks that arrive after it unloaded can no longer attach anything.
  function pluginContext(id, scope) {
    return {
      ...coreCtx,
      // Re-declare as a getter: object spread snapshots coreCtx.remote to its load-time value.
      get remote() { return useService('remote'); },
      moduleId: id,
      signal: scope.signal,
      setInterval: scope.setInterval,
      setTimeout: scope.setTimeout,
      onDispose: fn => scope.onUnload(id, fn),
      // Publish an in-process API to other plugins while this one is loaded (released on unload).
      provide: (name, value) => {
        const release = provideService(id, name, value);
        scope.onUnload(id, release);
        return release;
      },
      use: useService
    };
  }

  function serverEntryPath(dir, manifest) {
    const entry = typeof manifest?.serverEntry === 'string' ? manifest.serverEntry : './service.mjs';
    const target = resolve(dir, entry);
    return target.startsWith(resolve(dir) + (process.platform === 'win32' ? '\\' : '/')) ? target : '';
  }

  // The last code of an unloaded plugin, kept so its uninstall step can still run after a sync already stopped it.
  const retiredNamespaces = new Map();
  async function unloadPlugin(id) {
    const result = await bus.unload(id);
    if (loadedModules.get(id)?.namespace) retiredNamespaces.set(id, loadedModules.get(id).namespace);
    loadedModules.delete(id);
    if (!result.ok) status(`插件 ${id} 有 ${result.failures.length} 项清理未完成，可在插件中心重试`);
    return result;
  }

  async function loadPlugin(id, modDir) {
    const manifest = moduleRegistry.moduleManifest?.(id) || readModuleManifest(modDir);
    validateWindowFiles(modDir, manifest);
    const entryPath = serverEntryPath(modDir, manifest || {});
    if (manifest?.serverEntry && (!entryPath || !existsSync(entryPath))) throw new Error('插件后台入口缺失');
    const scope = bus.scope(id);
    // Settings the plugin defines itself exist while this instance is loaded; saved values stay on disk after it unloads.
    const schemaPath = typeof manifest?.settingsSchema === 'string' ? serverEntryPath(modDir, { serverEntry: manifest.settingsSchema }) : '';
    if (schemaPath && existsSync(schemaPath)) {
      const schema = await import(pathToFileURL(schemaPath).href);
      if (schema.PLUGIN_SETTINGS) scope.onUnload(id, registerPluginSettings(schema.PLUGIN_SETTINGS));
    }
    let namespace = null;
    if (entryPath && existsSync(entryPath)) {
      namespace = await import(pathToFileURL(entryPath).href);
      if (typeof namespace.registerModule === 'function') await namespace.registerModule(scope, pluginContext(id, scope));
    }
    loadedModules.set(id, { dir: modDir, namespace, scope });
  }

  async function ensureCoreMobileLink() {
    if (coreMobileLinkPromise) return coreMobileLinkPromise;
    coreMobileLinkPromise = Promise.resolve()
      .then(() => registerCoreMobileLink(bus, coreCtx))
      .catch(error => {
        status(`手机连接核心模块初始化失败: ${error?.message || error}`);
        coreMobileLinkPromise = null;
        return null;
      });
    return coreMobileLinkPromise;
  }

  async function ensureModulesLoaded() {
    if (stopped) return;
    if (syncingModules) return syncingModules;
    repairPluginsInBackground();
    syncingModules = (async () => {
      await ensureCoreMobileLink();
      if (stopped) return;
      registerPluginResolver();
      const wantIds = new Set(moduleRegistry.activeIds());
      let changed = false;
      for (const [id] of [...loadedModules]) {
        if (!wantIds.has(id)) { await unloadPlugin(id); changed = true; }
      }
      for (const id of wantIds) {
        if (stopped) break;
        const modDir = moduleRegistry.moduleDir(id);
        const prev = loadedModules.get(id);
        if (!modDir || prev?.dir === modDir) continue;
        changed = true;
        if (prev) await unloadPlugin(id);
        // One broken plugin must not take down every RPC (including modules.uninstall and update.install).
        try {
          await loadPlugin(id, modDir);
          if (moduleRegistry.moduleDir(id) === modDir) {
            try { moduleRegistry.confirmLoaded?.(id); } catch {}
          }
        } catch (error) {
          status(`插件 ${id} 加载失败: ${error?.message || error}`);
          try { await bus.unload(id); } catch {}
          loadedModules.delete(id);
          // A freshly updated plugin that fails to start falls back to the version that ran before.
          if (moduleRegistry.moduleDir(id) === modDir && moduleRegistry.rollback?.(id)) {
            const backDir = moduleRegistry.moduleDir(id);
            try {
              if (!backDir) throw Error('回退版本不可用');
              await loadPlugin(id, backDir);
              try { moduleRegistry.confirmLoaded?.(id); } catch {}
              status(`插件 ${id} 已回退到上一版本`);
            } catch {
              try { await bus.unload(id); } catch {}
              loadedModules.delete(id);
            }
          }
          if (!loadedModules.has(id)) loadedModules.set(id, { dir: moduleRegistry.moduleDir(id), failed: true, error: String(error?.message || error) });
        }
      }
      // Plugin settings exist only once their plugin is loaded, so their rules and agent hooks sync after loading.
      if (changed) try { moduleRegistry.syncIntegrations?.(); } catch {}
    })().finally(() => { syncingModules = null; });
    return syncingModules;
  }

  // Called by the registry before it deletes a plugin's files: stop the service, then let the plugin undo what it
  // set up outside Max (e.g. a managed engine copy). Windows drop its UI on the next injection.
  async function stopModule(id, { uninstall = false, purgeData = false, dir = '' } = {}) {
    if (syncingModules) await syncingModules.catch(() => {});
    const loaded = loadedModules.get(id);
    const failures = [];
    // Stop the plugin's hooks first so nothing it registered can undo its own uninstall step.
    if (loaded || bus.registeredModules().includes(id)) failures.push(...(await unloadPlugin(id)).failures);
    let namespace = loaded?.namespace || retiredNamespaces.get(id);
    retiredNamespaces.delete(id);
    if (uninstall && purgeData && dir && (!loaded?.namespace || loaded.dir !== dir)) {
      const manifest = readModuleManifest(dir);
      if (manifest?.id !== id) throw new Error('无法读取待清理插件的清单 ' + id);
      const entry = serverEntryPath(dir, manifest);
      if (!entry || (manifest.serverEntry && !existsSync(entry))) throw new Error('找不到插件清理入口 ' + id);
      namespace = existsSync(entry) ? await import(pathToFileURL(entry).href) : null;
    }
    // The plugin undoes what it set up outside Max and, on purge, deletes its secrets. It may answer with
    // { credentialFailures, keepDataFiles } so the registry keeps the index files of secrets it could not delete.
    let report = null;
    if (uninstall && typeof namespace?.uninstallModule === 'function') {
      try { report = await namespace.uninstallModule({ ...coreCtx, get remote() { return useService('remote'); }, moduleId: id }, { purgeData }); }
      catch (error) { failures.push({ error: String(error?.message || error) }); }
      for (const list of [report?.failures, report?.cleanupFailures]) {
        if (Array.isArray(list)) failures.push(...list);
      }
      if (report?.ok === false && !failures.length) failures.push({ error: report.error || '插件清理失败' });
    }
    return {
      ok: !failures.length,
      failures,
      ...(Array.isArray(report?.credentialFailures) && report.credentialFailures.length ? { credentialFailures: report.credentialFailures } : {}),
      ...(Array.isArray(report?.keepDataFiles) && report.keepDataFiles.length ? { keepDataFiles: report.keepDataFiles } : {})
    };
  }

  function listModulesWithCleanup() {
    const pending = bus.pendingCleanups();
    return moduleRegistry.listModules().map(mod => {
      const loaded = loadedModules.get(mod.id);
      if (loaded?.failed) mod = { ...mod, active: false, needsRepair: mod.source !== 'dev-local', error: loaded.error };
      return pending[mod.id] ? { ...mod, cleanupPending: true, cleanupErrors: pending[mod.id].map(f => f.error) } : mod;
    });
  }

  const runningIds = () => moduleRegistry.activeIds().filter(id => !loadedModules.get(id)?.failed);

  // Keep renderer reloads deferred until delivery of the RPC reply, but wait
  // for service registration and any rollback before reporting success.
  async function confirmMutation(result) {
    const ids = result.results ? result.results.filter(r => r.ok).map(r => r.id)
      : result.installed || (result.id ? [result.id] : []);
    if (!ids.length) return result;
    const requested = new Map(ids.map(id => [id, moduleRegistry.moduleDir(id)]));
    if (syncingModules) await syncingModules;
    for (const id of ids) if (loadedModules.get(id)?.failed) loadedModules.delete(id);
    await ensureModulesLoaded();
    const failures = new Map();
    for (const [id, dir] of requested) {
      const loaded = loadedModules.get(id);
      if (loaded && !loaded.failed && loaded.dir === dir) continue;
      const version = moduleRegistry.moduleManifest?.(id)?.version || '';
      const reason = loaded?.failed ? loaded.error : version ? '已回退至 ' + version : '插件无法启动';
      failures.set(id, { id, ok: false, version, error: '插件 ' + id + ' 加载失败：' + reason });
    }
    if (result.results) return { ...result, results: result.results.map(r => failures.get(r.id) || r) };
    if (result.installed) return { ...result, installed: ids.filter(id => !failures.has(id)), failed: [...(result.failed || []), ...failures.values()] };
    return failures.get(result.id) || result;
  }

  const REPAIR_RETRY_MS = 10 * 60 * 1000;
  let repairDueAt = 0, repairing = false;
  // After a core upgrade the plugins installed for the previous core are fetched again in the background;
  // a failed attempt (offline, slow link) is retried on the next activity after REPAIR_RETRY_MS.
  function repairPluginsInBackground() {
    if (repairing || Date.now() < repairDueAt || typeof moduleRegistry.repairSelected !== 'function') return;
    repairing = true;
    void moduleRegistry.repairSelected().then(results => {
      const ok = results.filter(r => r.ok);
      const failed = results.filter(r => !r.ok);
      for (const r of failed) status(`插件 ${r.id} 暂时无法更新: ${r.error}`);
      repairDueAt = failed.length ? Date.now() + REPAIR_RETRY_MS : Infinity;
      if (ok.length && !stopped) {
        status(`已为当前核心更新 ${ok.length} 个插件`);
        reloadAfterModuleChange = true;
        if (!pendingModuleReplies) void poll();
      }
    }).catch(error => {
      repairDueAt = Date.now() + REPAIR_RETRY_MS;
      status(`插件修复失败: ${error?.message || error}`);
    }).finally(() => { repairing = false; });
  }

  function buildClientSource(origin, declaredNames, windowClass = null) {
    const activeModules = runningIds();
    // Plugins put the globals their window scripts need into one object through this hook.
    const initialGlobals = bus.runSync('window.initialState', {}, { window: windowClass || null });
    const { staleGlobals, clientTeardown } = clientGlobalHygiene();
    return nativeSource(origin, declaredNames, {
      initialGlobals,
      staleGlobals,
      clientTeardown,
      remote: windowClass,
      activeModules,
      initialSettings: settings.get(),
      modulesCatalog: listModulesWithCleanup(),
      resolveModuleDir: id => moduleRegistry.moduleDir(id)
    });
  }

  // Plugin manifests declare which globals their client scripts own and how to release them, so a window that
  // no longer loads the plugin does not keep a live observer or a stale constructor. Names stay known after a
  // hot uninstall removes the manifest, until the core restarts.
  const knownClientGlobals = new Set(), knownClientTeardown = new Set();
  function clientGlobalHygiene() {
    try {
      for (const mod of moduleRegistry.listModules()) {
        const manifest = moduleRegistry.moduleManifest?.(mod.id) || readModuleManifest(moduleRegistry.moduleDir(mod.id));
        for (const name of Array.isArray(manifest?.clientGlobals) ? manifest.clientGlobals : []) knownClientGlobals.add(name);
        for (const expr of Array.isArray(manifest?.clientTeardown) ? manifest.clientTeardown : []) knownClientTeardown.add(expr);
      }
    } catch { /* A registry that cannot list modules still boots without hygiene. */ }
    return { staleGlobals: [...knownClientGlobals], clientTeardown: [...knownClientTeardown] };
  }

  function canReloadClient(force) {
    if (stopped) return false;
    if (!pendingModuleReplies && !reloadAfterModuleChange) return true;
    if (force) reloadAfterModuleChange = true;
    return false;
  }

  function extraTargetSpecs() {
    const specs = bus.runSync('window.extraTargets', [], {});
    return (Array.isArray(specs) ? specs : []).filter(spec => spec && typeof spec.match === 'function' && typeof spec.attach === 'function');
  }

  async function disposeExtraTarget(entry) {
    try { await entry.dispose?.(); } catch {}
    try { entry.client.socket.close(); } catch {}
  }

  // Extra targets (e.g. Antigravity's Swarm board iframes) are matched and attached by a plugin; the core only
  // connects the debug client and disposes it when the target or the plugin disappears.
  async function syncExtraTargets(targets) {
    const specs = extraTargetSpecs();
    const wanted = [];
    for (const target of targets) {
      if (isInternalSubviewTarget(target)) continue;
      const spec = specs.find(candidate => { try { return candidate.match(target); } catch { return false; } });
      if (spec) wanted.push({ target, spec });
    }
    for (const { target, spec } of wanted) {
      if (stopped) return;
      let entry = extraClients.get(target.id);
      if (entry && entry.endpoint !== target.webSocketDebuggerUrl) {
        await disposeExtraTarget(entry);
        extraClients.delete(target.id);
        entry = null;
      }
      if (!entry) {
        const client = await connect(target.webSocketDebuggerUrl);
        if (stopped) { client.socket.close(); return; }
        client.endpoint = target.webSocketDebuggerUrl;
        client.url = target.url;
        try {
          const attached = await spec.attach(client, { target, settings: settings.get(), status });
          entry = { client, endpoint: target.webSocketDebuggerUrl, dispose: attached?.dispose, sync: attached?.sync };
        } catch (error) {
          try { client.socket.close(); } catch {}
          status(`附加窗口失败: ${error?.message || error}`);
          continue;
        }
        if (stopped) { await disposeExtraTarget(entry); return; }
        extraClients.set(target.id, entry);
        client.socket.addEventListener('close', () => {
          if (extraClients.get(target.id) === entry) extraClients.delete(target.id);
        });
      } else {
        try { await entry.sync?.(settings.get()); } catch {}
      }
    }
    const ids = new Set(wanted.map(({ target }) => target.id));
    for (const [id, entry] of [...extraClients]) {
      if (!ids.has(id)) { await disposeExtraTarget(entry); extraClients.delete(id); }
    }
  }
  const filterPortableSettings = obj => {
    const portable = portableSettingKeys();
    return Object.fromEntries(Object.entries(obj || {}).filter(([k]) => portable.has(k)));
  };
  async function maybeReloadForWorkbenchUnwrap(targetId, client) {
    const key = `${targetId}:${client.origin || ''}`;
    const tried = unwrapReloadedTargets.get(key) || 0;
    // An SSH window first revalidates its cached 14 MB bundle (no-cache + ETag) instead of
    // downloading it again through the tunnel; only if that leaves it wrapped is the cache bypassed.
    const remote = Boolean(client.windowClass?.remote);
    if (stopped || !client.fetchEnabled || tried >= (remote ? 2 : 1)) return false;
    const check = await client.send('Runtime.evaluate', {
      expression: `typeof globalThis.__agyCompatibilityError==='string'&&globalThis.__agyCompatibilityError.startsWith('Antigravity compatibility:')&&!globalThis.__agyWorkbenchUnwrapped?(e=>(delete globalThis.__agyCompatibilityError,globalThis.__agyNativeBootPending=true,e))(globalThis.__agyCompatibilityError):''`,
      returnByValue: true
    }).catch(() => null);
    const compatibilityError = check?.result?.value;
    if (stopped || typeof compatibilityError !== 'string' || !compatibilityError.startsWith('Antigravity compatibility:')) return false;
    try {
      await client.send('Page.reload', { ignoreCache: !remote || tried > 0 });
    } catch {
      // The page never reloaded: show the diagnostic again and let the next attach retry.
      await client.send('Runtime.evaluate', {
        expression: `globalThis.__agyCompatibilityError=${JSON.stringify(compatibilityError)};delete globalThis.__agyNativeBootPending;`
      }).catch(() => {});
      return false;
    }
    unwrapReloadedTargets.set(key, tried + 1);
    status('正在重载窗口以解除 2.39+ 闭包隔离');
    return true;
  }

  // Fulfill 304 /main.js revalidations from a local Antigravity server only when its ETag matches verbatim.
  async function resolveWorkbenchScriptByEtag(etag) {
    const want = String(etag || '').trim();
    if (!want) return '';
    const origins = new Set();
    for (const c of clients.values()) {
      if (c.origin && !c.windowClass?.remote) origins.add(c.origin);
    }
    for (const localOrigin of origins) {
      const bundle = await readLocalBundle(localOrigin).catch(() => null);
      if (bundle?.status === 200 && typeof bundle.source === 'string' && String(bundle.headers?.etag || '').trim() === want) {
        return bundle.source;
      }
    }
    return '';
  }

  // Plugins classify a window (remote host, kind) through this hook; the core only asks and stores the answer.
  async function classifyWindow(client, target, probe = {}) {
    const evaluate = expression => client.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    }).then(result => result?.result?.value);
    const info = await bus.runAsync('window.classify', null, { target, probe, evaluate });
    if (!info || typeof info !== 'object' || !info.kind) return null;
    return { kind: String(info.kind), host: String(info.host || ''), remote: info.remote !== false };
  }

  const initializeClient = async (target, client) => {
    await ensureModulesLoaded();
    if (stopped) return;
    const origin = new URL(target.url).origin;
    const workbenchResourceUrl = new URL('/main.js', origin).href;
    const mainFrame = (await client.send('Page.getFrameTree', {}, 15000)).frameTree.frame.id;
    const contexts = new Set();
    const contextGlobals = new Map();
    const contextGlobalPromises = new Map();
    const releaseRemoteObject = objectId => {
      if (objectId) void client.send('Runtime.releaseObject', { objectId }).catch(() => {});
    };
    const clearContextGlobal = contextId => {
      const oldId = contextGlobals.get(contextId);
      contextGlobals.delete(contextId);
      contextGlobalPromises.delete(contextId);
      if (oldId) releaseRemoteObject(oldId);
    };
    const clearAllContextGlobals = () => {
      const oldIds = [...contextGlobals.values()];
      contextGlobals.clear();
      contextGlobalPromises.clear();
      for (const oldId of oldIds) releaseRemoteObject(oldId);
    };
    client.contextAbort = new AbortController();
    const rotateClientAbort = () => {
      try { client.contextAbort?.abort(); } catch {}
      client.contextAbort = new AbortController();
    };
    const deliverRpcReply = async (contextId, rpcId, reply, rpcInstanceId = '') => {
      if (!contexts.has(contextId)) return;
      const payloadJson = JSON.stringify(reply);
      const getGlobalObjectId = async () => {
        const cached = contextGlobals.get(contextId);
        if (cached) return cached;
        const inflight = contextGlobalPromises.get(contextId);
        if (inflight) return inflight;
        const promise = (async () => {
          const res = await client.send('Runtime.evaluate', {
            expression: 'globalThis',
            contextId,
            returnByValue: false,
            objectGroup: 'agy-rpc-global'
          });
          const objId = res?.result?.objectId || '';
          if (!objId) return '';
          if (!contexts.has(contextId)) {
            releaseRemoteObject(objId);
            return '';
          }
          const prev = contextGlobals.get(contextId);
          if (prev && prev !== objId) releaseRemoteObject(prev);
          contextGlobals.set(contextId, objId);
          return objId;
        })().finally(() => {
          if (contextGlobalPromises.get(contextId) === promise) contextGlobalPromises.delete(contextId);
        });
        contextGlobalPromises.set(contextId, promise);
        return promise;
      };
      const invokeWithGlobal = async objId => {
        const res = await client.send('Runtime.callFunctionOn', {
          objectId: objId,
          functionDeclaration: 'function(id, json, inst) { return typeof globalThis.__agyPowertoolsReceive === "function" ? Boolean(globalThis.__agyPowertoolsReceive(id, JSON.parse(json), inst)) : false; }',
          arguments: [{ value: rpcId }, { value: payloadJson }, { value: rpcInstanceId }],
          returnByValue: true,
          silent: true
        });
        if (res?.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'RPC 投递异常');
        }
        return Boolean(res?.result?.value);
      };
      const isTimeoutErr = err => /超时|timeout/i.test(String(err?.message || ''));
      let globalObjId = '';
      try {
        globalObjId = await getGlobalObjectId();
      } catch (initErr) {
        if (isTimeoutErr(initErr) || !contexts.has(contextId)) throw initErr;
        clearContextGlobal(contextId);
      }
      if (globalObjId && contexts.has(contextId)) {
        try {
          await invokeWithGlobal(globalObjId);
          return;
        } catch (err) {
          if (isTimeoutErr(err) || !contexts.has(contextId)) throw err;
          clearContextGlobal(contextId);
          try {
            const refreshedId = await getGlobalObjectId();
            if (refreshedId && contexts.has(contextId)) {
              await invokeWithGlobal(refreshedId);
              return;
            }
          } catch (retryErr) {
            if (isTimeoutErr(retryErr) || !contexts.has(contextId)) throw retryErr;
            clearContextGlobal(contextId);
          }
        }
      }
      if (!contexts.has(contextId)) return;
      const fallbackRes = await client.send('Runtime.evaluate', {
        expression: `typeof globalThis.__agyPowertoolsReceive==='function'?Boolean(globalThis.__agyPowertoolsReceive(${JSON.stringify(rpcId)},JSON.parse(${JSON.stringify(payloadJson)}),${JSON.stringify(rpcInstanceId)})):false`,
        contextId,
        returnByValue: true
      });
      if (fallbackRes?.exceptionDetails) {
        throw new Error(fallbackRes.exceptionDetails.exception?.description || fallbackRes.exceptionDetails.text || 'RPC 回退投递异常');
      }
    };
    const resolveHost = async () => {
      if (client.windowClass?.host) return client.windowClass.host;
      if (client.windowClass && !client.windowClass.remote) return '';
      try {
        const classified = await classifyWindow(client, target, { title: target.title || '' });
        if (classified) {
          client.windowClass = classified;
          client.sshKind = classified.kind;
          client.sshHost = classified.host;
        }
      } catch { /* Keep unresolved if renderer is navigating. */ }
      return client.windowClass?.host || '';
    };
    client.onEvent(async event => {
      if (stopped) return;
      if (event.method === 'Fetch.requestPaused') {
        return interceptWorkbenchMainScript(client, event.params, workbenchResourceUrl, {
          onWarning: msg => status(msg),
          resolveByEtag: resolveWorkbenchScriptByEtag,
          ...(client.windowClass?.remote ? { bodyTimeoutMs: 120000 } : {})
        }).catch(() => {});
      }
      if (event.method === 'Runtime.executionContextCreated') {
        const context = event.params.context;
        if (context.origin === origin && context.auxData?.isDefault && context.auxData.frameId === mainFrame) contexts.add(context.id);
        return;
      }
      if (event.method === 'Runtime.executionContextDestroyed') { contexts.delete(event.params.executionContextId); clearContextGlobal(event.params.executionContextId); return; }
      // Same-origin reloads keep the window's remote classification; origin changes reconnect the client in poll().
      if (event.method === 'Runtime.executionContextsCleared') { contexts.clear(); clearAllContextGlobals(); rotateClientAbort(); return; }
      if (event.method !== 'Runtime.bindingCalled' || event.params.name !== '__agyPowertoolsHost') return;
      if (!contexts.has(event.params.executionContextId)) return;
      let envelope;
      // 2 MiB leaves room for a JSON-escaped 512 KB file save from the file tree;
      // clipboard.write allows up to 32 MiB for full-conversation Markdown exports, modules.importOffline for offline plugin packages.
      const rawPayload = typeof event.params.payload === 'string' ? event.params.payload : '';
      try {
        if (rawPayload.length > MAX_CLIPBOARD_RPC_PAYLOAD_BYTES) return;
        if (rawPayload.length > MAX_RPC_PAYLOAD_BYTES && !rawPayload.includes('"clipboard.write"') && !rawPayload.includes('"modules.importOffline"')) return;
        envelope = JSON.parse(rawPayload);
      } catch { return; }
      if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return;
      const rpcId = Number.isInteger(envelope.__rpcId) ? envelope.__rpcId : envelope.id;
      const rpcMethod = typeof envelope.__rpcMethod === 'string' ? envelope.__rpcMethod : envelope.method;
      const rpcInstanceId = typeof envelope.__rpcInstanceId === 'string' ? envelope.__rpcInstanceId : '';
      if (!Number.isInteger(rpcId) || typeof rpcMethod !== 'string') return;
      if (rawPayload.length > MAX_RPC_PAYLOAD_BYTES && rpcMethod !== 'clipboard.write' && rpcMethod !== 'modules.importOffline') return;
      const hasIsolatedPayload = Boolean(
        envelope.payload && typeof envelope.payload === 'object' && !Array.isArray(envelope.payload)
        && (Number.isInteger(envelope.__rpcId) || Object.keys(envelope).every(key => key === 'id' || key === 'method' || key === 'payload' || key === '__rpcInstanceId'))
      );
      const request = hasIsolatedPayload ? { ...envelope.payload, method: rpcMethod } : { ...envelope, method: rpcMethod };
      const mutatesModules = MODULE_MUTATIONS.has(request.method);
      if (mutatesModules) pendingModuleReplies++;
      let reply;
      let afterReply = null;
      try {
        await ensureModulesLoaded();
        const alwaysAllowed = ['native.compatBlocked', 'settings.get', 'settings.set', 'settings.export', 'settings.import', 'modules.list', 'modules.checkUpdates', ...MODULE_MUTATIONS, 'update.check', 'update.install', 'update.status'];
        if (!settings.get().enabled && !alwaysAllowed.includes(request.method)) throw new Error('Antigravity Max 已关闭');
        if (request.method === 'native.compatBlocked') {
          const error = sanitizeCompatError(request.error);
          const clientVersion = sanitizeCompatClientVersion(request.clientVersion) || sanitizeCompatClientVersion(client.clientVersion);
          client.compatBlockedInfo = { error, clientVersion, needsReload: request.needsReload === true };
          reply = { ok: true };
          afterReply = () => {
            void (async () => {
              if (stopped || clients.get(target.id) !== client) return;
              const noticeSettings = settings.get();
              if (noticeSettings.enabled === false) return;
              // The boot waits for the app to render, so this report can arrive after attach's own unwrap check already passed.
              if (await maybeReloadForWorkbenchUnwrap(target.id, client)) {
                client.compatBlockedInfo = null;
                client.retryAfter = Date.now() + 15000;
                return;
              }
              if (stopped || clients.get(target.id) !== client) return;
              const compatKey = `${clientVersion}|${error}`;
              if (compatKey !== lastLoggedCompatKey) {
                lastLoggedCompatKey = compatKey;
                const clientLabel = clientVersion ? ` (Antigravity ${clientVersion})` : '';
                status(`界面兼容失败${clientLabel}: ${error}`);
              }
              try { onCompatibilityError?.({ error, clientVersion, targetId: target.id }); } catch {}
              let noticeUpdateState = null;
              try { noticeUpdateState = await resolveUpdateStatus(); } catch {}
              if (stopped || clients.get(target.id) !== client) return;
              const latestSettings = settings.get();
              if (latestSettings.enabled === false) return;
              const payload = buildCompatNoticePayload(client, latestSettings, latestUpdateCheckSnapshot, noticeUpdateState);
              const signature = compatNoticeSignature(payload);
              if (client.compatNoticeInstalled && client.lastCompatNoticeSignature === signature) return;
              try {
                await syncCompatNoticeOnClient(client, payload);
                client.lastCompatNoticeSignature = signature;
              } catch {}
            })().catch(() => {});
          };
        }
        else if (request.method === 'settings.get') reply = settings.get();
        else if (request.method === 'settings.set') {
          const prevSettings = settings.get();
          reply = settings.set(request.settings);
          // Plugin rules and agent hooks may follow any setting.
          try { moduleRegistry.syncIntegrations?.(); } catch {}
          bus.runSync('settings.changed', reply, { prev: prevSettings, patch: request.settings });
          for (const entry of extraClients.values()) { try { void entry.sync?.(reply); } catch {} }
          if (prevSettings.enabled !== reply.enabled || prevSettings.language !== reply.language) {
            afterReply = () => { void stop.syncCompatNotice?.().catch(() => {}); };
          }
        }
        else if (request.method === 'settings.export') {
          if (!settings.get().enabled) throw new Error('Antigravity Max 已关闭');
          const bundle = exportSanitizedSettings(settings.get());
          bundle.settings = filterPortableSettings(bundle.settings);
          reply = { bundle };
        }
        else if (request.method === 'settings.import') {
          if (!settings.get().enabled) throw new Error('Antigravity Max 已关闭');
          const patch = filterPortableSettings(importSanitizedSettings(request.bundle, settings.get()));
          if (!Object.keys(patch).length) throw new Error('没有可以导入的设置');
          reply = { patch };
        }
        else if (request.method === 'modules.list') {
          let catalogSync = { synced: false, error: '' };
          if (request.refresh === true && typeof moduleRegistry.refreshCatalog === 'function') {
            try {
              await moduleRegistry.refreshCatalog();
              catalogSync = { synced: true, error: '' };
            } catch (error) {
              catalogSync = { synced: false, error: String(error?.message || error) };
            }
          }
          reply = {
            ok: true,
            modules: listModulesWithCleanup(),
            activeIds: runningIds(),
            catalog: moduleRegistry.catalogInfo?.() || null,
            catalogSync
          };
        }
        else if (request.method === 'modules.checkUpdates') {
          reply = {
            ok: true,
            updates: await moduleRegistry.checkUpdates(),
            modules: listModulesWithCleanup(),
            catalog: moduleRegistry.catalogInfo?.() || null
          };
        }
        else if (MODULE_MUTATIONS.has(request.method)) {
          if (request.method === 'modules.install') reply = await moduleRegistry.installModule(request.id);
          else if (request.method === 'modules.update') reply = await moduleRegistry.updateModule(request.id);
          else if (request.method === 'modules.installRecommended') reply = await moduleRegistry.installRecommended();
          else if (request.method === 'modules.updateAll') {
            const failedIds = [...loadedModules].filter(([, instance]) => instance.failed).map(([id]) => id);
            reply = await moduleRegistry.updateAll(failedIds);
          }
          else if (request.method === 'modules.uninstall') {
            reply = await moduleRegistry.uninstallModule(request.id, { purgeData: request.purgeData === true });
            if (!reply.ok && reply.cleanupFailures?.length) {
              await ensureModulesLoaded();
              reply = { ...reply, modules: listModulesWithCleanup(), activeIds: runningIds() };
            }
          }
          else if (request.method === 'modules.importOffline') {
            if (typeof request.data !== 'string' || !request.data) throw new Error('离线包为空');
            reply = await moduleRegistry.importOffline(Buffer.from(request.data, 'base64'), { install: Array.isArray(request.install) ? request.install : [] });
          } else if (request.method === 'modules.retryCleanup') {
            const failures = [];
            for (const id of Object.keys(bus.pendingCleanups())) failures.push(...(await bus.retryCleanup(id)).failures.map(f => ({ id, ...f })));
            moduleRegistry.ensureInitialized();
            reply = { ok: failures.length === 0, failures, modules: listModulesWithCleanup() };
          }
          else if (request.method === 'modules.mountDev') reply = { ok: true, modules: await moduleRegistry.mountDev(request.id, request.path) };
          else if (request.method === 'modules.unmountDev') {
            await moduleRegistry.unmountDev(request.id);
            // The dev service may have failed. Report the state of its replacement, not the old instance.
            if (syncingModules) await syncingModules;
            await ensureModulesLoaded();
            const pending = bus.pendingCleanups()[request.id];
            reply = { ok: true, ...(pending?.length ? { cleanupPending: true } : {}) };
          }
          if (reply?.ok) {
            reloadAfterModuleChange = true;
            if (['modules.install', 'modules.update', 'modules.installRecommended', 'modules.updateAll', 'modules.importOffline'].includes(request.method)) {
              reply = await confirmMutation(reply);
            }
            reply = { ...reply, modules: listModulesWithCleanup() };
          }
        }
        else if (request.method === 'clipboard.write') {
          if (typeof request.text !== 'string') throw new Error('剪贴板内容无效');
          await writeSystemClipboard(request.text);
          reply = { ok: true };
        }
        else if (request.method === 'update.check') {
          reply = await checkUpdates({ currentVersion: pluginVersion, home: paths.home });
          recordUpdateCheckSnapshot(reply);
        }
        else if (request.method === 'update.install') reply = await installUpdate({ currentVersion: pluginVersion, expectedVersion: request.version, home: paths.home });
        else if (request.method === 'update.status') reply = await resolveUpdateStatus();
        else {
          const dispatched = await bus.dispatchRpc(request.method, request, {
            resolveHost,
            sshKind: client.windowClass?.kind || '',
            remote: Boolean(client.windowClass?.remote),
            clientId: target.id,
            clientSignal: client.contextAbort?.signal,
            resolveModuleDir: id => moduleRegistry.moduleDir(id),
            pushClientEval: (expression, evalOpts = {}) => client.send('Runtime.evaluate', {
              expression,
              contextId: event.params.executionContextId,
              ...evalOpts
            })
          });
          if (dispatched.handled) reply = dispatched.reply;
          else throw new Error('不支持的操作');
        }
        if (mutatesModules && reply?.ok) reply = { ...reply, activeIds: runningIds(), settings: settings.get() };
      } catch (error) { reply = { error: error.message, ...(error?.code ? { errorCode: String(error.code) } : {}) }; }
      let replySent = false;
      try {
        await deliverRpcReply(event.params.executionContextId, rpcId, reply, rpcInstanceId);
        replySent = true;
      } catch (deliverErr) {
        if (contexts.has(event.params.executionContextId) && !/已断开|Cannot find context|Execution context was destroyed/i.test(String(deliverErr?.message || ''))) {
          status(`RPC 回包投递失败 (${rpcMethod}): ${deliverErr?.message || deliverErr}`);
        }
      } finally {
        if (afterReply && replySent) setImmediate(afterReply);
        if (mutatesModules && --pendingModuleReplies === 0 && reloadAfterModuleChange) await poll();
      }
    });
    client.fetchEnabled = false;
    if (stopped) return;
    await client.send('Fetch.enable', {
      patterns: [{ urlPattern: workbenchResourceUrl + '*', resourceType: 'Script', requestStage: 'Response' }]
    }).then(() => { client.fetchEnabled = true; }, () => {});
    await client.send('Runtime.enable');
    await client.send('Runtime.addBinding', { name: '__agyPowertoolsHost' });
    const agent = await client.send('Runtime.evaluate', {
      expression: `(async()=>{const ua=navigator.userAgent||'';const isHub=Boolean(/Antigravity\\//.test(ua)||globalThis.electronNative||globalThis.createFileRoute);return{ua,isHub,title:typeof document!=='undefined'?document.title||'':''};})()`,
      awaitPromise: true,
      returnByValue: true
    });
    const probe = agent.result?.value;
    if (probe && typeof probe === 'object' && probe.isHub === false) {
      throw new Error('调试目标不是 Antigravity 主窗口');
    }
    const ua = typeof probe === 'string' ? probe : (probe && typeof probe === 'object' ? String(probe.ua || '') : '');
    const version = ua.match(/Antigravity\/([0-9.]+)/)?.[1] || 'unknown';
    client.clientVersion = version === 'unknown' ? '' : version;
    client.windowClass = await classifyWindow(client, target, probe && typeof probe === 'object' ? probe : {}).catch(() => null);
    if (stopped) return;
    client.sshKind = client.windowClass?.kind || '';
    client.sshHost = client.windowClass?.host || '';
    const isRemoteTarget = Boolean(client.windowClass?.remote);
    const fallbackFetch = (_origin, reqHeaders = {}) => fetchBundleFromPage(client, origin, reqHeaders, { chunked: true });
    client.declaredNames = await discover(origin, {
      version,
      fallbackFetch,
      ...(isRemoteTarget ? { cacheScope: 'ssh', preferFallback: true } : usingWslBridge ? { preferFallback: true } : {})
    });
    if (stopped) return;
    const source = buildClientSource(origin, client.declaredNames, client.windowClass);
    client.origin = origin;
    client.endpoint=target.webSocketDebuggerUrl;
    await client.send('Page.enable');
    if (stopped) return;
    client.registration = client.send('Page.addScriptToEvaluateOnNewDocument', { source });
    const installed = await client.registration;
    client.scriptId = installed?.identifier || '';
    client.registration = null;
    if (stopped) return;
    client.evaluation = client.send('Runtime.evaluate', { expression: source });
    const result = await client.evaluation;
    client.evaluation = null;
    if (stopped) return;
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    await maybeReloadForWorkbenchUnwrap(target.id, client);
  };
  const attach = async target => {
    if (stopped) return;
    const client = await connect(target.webSocketDebuggerUrl);
    if (stopped) { closeClientSocket(client); return; }
    pendingProbes.add(client);
    client.socket.addEventListener('close', () => pendingProbes.delete(client), { once: true });
    let handedOff = false;
    try {
      if (stopped) return;
      await initializeClient(target, client);
      if (stopped) return;
      if (client.socket.readyState != null && client.socket.readyState !== WebSocket.OPEN) {
        throw new Error('调试接口已断开');
      }
      client.socket.addEventListener('close', () => {
        try { client.contextAbort?.abort(); } catch {}
        if (clients.get(target.id) === client) {
          clients.delete(target.id);
          bus.runSync('hubWindows.changed');
        }
      });
      pendingProbes.delete(client);
      clients.set(target.id, client);
      handedOff = true;
      bus.runSync('hubWindows.changed');
    } finally {
      if (!handedOff) {
        client.contextAbort?.abort();
        if (client.scriptId) {
          await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: client.scriptId }).catch(() => {});
          await client.send('Runtime.evaluate', { expression: 'globalThis.__agyPowertools?.dispose()' }).catch(() => {});
        }
        closeClientSocket(client);
      }
    }
    status('已接入原生输入框');
  };
  const pollInternal = async () => {
    if (stopped || polling) return;
    polling = true;
    const forceReload = reloadAfterModuleChange && !pendingModuleReplies;
    if (forceReload) reloadAfterModuleChange = false;
    try {
      const port = Number(readFileSync(activePortFile, 'utf8').split('\n')[0]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('调试端口不可用');
      let targets;
      let directErr = null;
      if (!usingWslBridge) {
        try {
          targets = await fetchCdpTargets('127.0.0.1', port, wsl ? 1500 : 5000, stopController.signal, { leakedEnvProxy: leakedEnvProxy.length > 0 });
          if (stopped) return;
        } catch (err) {
          directErr = err;
          if (stopped) return;
          if (!wsl) throw err;
        }
      }
      if (!targets && wsl) {
        if (stopped) { await closeWslBridge(); return; }
        try {
          if (!wslBridge) wslBridge = createCdpBridge();
          if (stopped) { await closeWslBridge(); return; }
          const ep = await wslBridge.endpointFor(port);
          if (stopped) { await closeWslBridge(); return; }
          const rawTargets = await fetchCdpTargets(ep.host, ep.port, 5000, stopController.signal, { leakedEnvProxy: leakedEnvProxy.length > 0 });
          if (stopped) { await closeWslBridge(); return; }
          if (!Array.isArray(rawTargets)) throw new Error('调试接口返回格式异常');
          targets = wslBridge.rewriteTargets(rawTargets, port);
          if (stopped) { await closeWslBridge(); return; }
          usingWslBridge = true;
        } catch (bridgeErr) {
          if (stopped) { await closeWslBridge(); return; }
          usingWslBridge = false;
          throw directErr || bridgeErr;
        }
      }
      if (stopped) return;
      if (!Array.isArray(targets)) throw new Error('调试接口返回格式异常');
      debugPortReached = true;
      lastPollError = null;
      portReachable = true;
      try { onDebugPortReady?.(); } catch {}
      const hubs = targets.filter(t => isHubTarget(t) || (isLoopbackPage(t) && clients.get(t.id)?.origin === new URL(t.url).origin));
      lastPageTargets = targets.filter(isLoopbackPage).map(t => ({ title: String(t.title || ''), matched: hubs.includes(t) }));
      matchedTargets = hubs.length;
      const nextMountErrors = new Map();
      let healthyHubs = 0;
      let compatFailure = null;
      const compatBlockedClients = [];
      let hubError = null;
      await forEachTarget(hubs, async target => {
        if (stopped) return;
        let client = clients.get(target.id);
        try {
          if(client&&(client.origin!==new URL(target.url).origin||client.endpoint!==target.webSocketDebuggerUrl)){
            closeClientSocket(client);clients.delete(target.id);client=null;
          }
          if (!client) {
            await attach(target);
            if (stopped) return;
          } else if (forceReload || Date.now() >= (client.retryAfter || 0)) {
            if (!canReloadClient(forceReload)) return;
            // A live CDP connection does not guarantee that its renderer survived or matches current buildHash.
            await ensureModulesLoaded();
            if (stopped) return;
            let needsReload = forceReload;
            if (!needsReload) {
              const { buildHash } = readNativeScripts({
                activeModules: runningIds(),
                resolveModuleDir: id => moduleRegistry.moduleDir(id)
              });
              const result = await client.send('Runtime.evaluate', {
                expression: `location.origin===${JSON.stringify(client.origin)} ? ({restore:(!globalThis.__agyPowertools||globalThis.__agyPowertools.version!==${JSON.stringify(pluginVersion)}||globalThis.__agyPowertools.buildHash!==${JSON.stringify(buildHash)}||globalThis.__agyPowertools.status?.healthy===false) && !globalThis.__agyNativeBootPending && !globalThis.__agyPowertoolsPending && !(globalThis.__agyCompatibilityError && globalThis.__agyCompatibilityBlocked!==false && globalThis.__agyCompatibilityErrorVersion===${JSON.stringify(pluginVersion)} && globalThis.__agyCompatibilityErrorBuildHash===${JSON.stringify(buildHash)}) && document.readyState!=='loading',healthy:Boolean(globalThis.__agyPowertools?.version===${JSON.stringify(pluginVersion)} && globalThis.__agyPowertools?.buildHash===${JSON.stringify(buildHash)} && globalThis.__agyPowertools?.status?.healthy===true),compatBlocked:Boolean(globalThis.__agyCompatibilityError && globalThis.__agyCompatibilityBlocked!==false && globalThis.__agyCompatibilityErrorVersion===${JSON.stringify(pluginVersion)} && globalThis.__agyCompatibilityErrorBuildHash===${JSON.stringify(buildHash)}),compatError:typeof globalThis.__agyCompatibilityError==='string' ? globalThis.__agyCompatibilityError : '',needsReload:globalThis.__agyCompatibilityNeedsReload===true,clientVersion:typeof navigator==='object' ? (String(navigator?.userAgent||'').match(/Antigravity\\/([0-9.]+)/)?.[1]||'') : '',compatNoticeActive:Boolean(globalThis.__agyCompatNotice && (globalThis.__agyCompatNotice.isMounted?.() || globalThis.__agyCompatNotice.isDismissed?.()))}) : null`,
                returnByValue: true
              });
              if (stopped) return;
              const v = result.result?.value;
              if (v === true) {
                needsReload = true;
              } else if (v && typeof v === 'object') {
                const cur = settings.get();
                if (v.healthy) healthyHubs++;
                if (v.healthy || !v.compatBlocked) {
                  client.compatBlockedInfo = null;
                }
                if (v.healthy || cur.enabled === false) {
                  client.lastCompatNoticeSignature = '';
                  client.compatNoticeInstalled = false;
                  if (v.compatNoticeActive) {
                    try { await client.send('Runtime.evaluate', { expression: disposeCompatNoticeExpression(client.origin ? { origin: client.origin } : {}) }); } catch {}
                    if (stopped) return;
                  }
                }
                if (v.compatBlocked && !v.healthy) {
                  const compatInfo = {
                    error: sanitizeCompatError(String(v.compatError || '')),
                    clientVersion: sanitizeCompatClientVersion(String(v.clientVersion || client.clientVersion || '')),
                    needsReload: v.needsReload === true
                  };
                  client.compatBlockedInfo = compatInfo;
                  if (cur.enabled !== false) {
                    compatBlockedClients.push({ client, compatNoticeActive: Boolean(v.compatNoticeActive) });
                  }
                  if (!compatFailure) {
                    compatFailure = { ...compatInfo, targetId: target.id };
                  }
                }
                needsReload = v.restore === true;
              }
            }
            if (needsReload && canReloadClient(forceReload)) {
              if (!client.windowClass || (client.windowClass.remote && !client.windowClass.host)) {
                const classified = await classifyWindow(client, target, { title: target.title || '' }).catch(() => null);
                if (!canReloadClient(forceReload)) return;
                if (classified) {
                  const changed = client.windowClass?.kind !== classified.kind || client.windowClass?.host !== classified.host || Boolean(client.windowClass?.remote) !== Boolean(classified.remote);
                  client.windowClass = classified;
                  client.sshKind = classified.kind;
                  client.sshHost = classified.host;
                  if (changed) bus.runSync('hubWindows.changed');
                }
              }
              const nextSource = buildClientSource(client.origin, client.declaredNames, client.windowClass);
              try {
                if (client.scriptId) await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: client.scriptId });
                if (stopped) return;
                client.registration = client.send('Page.addScriptToEvaluateOnNewDocument', { source: nextSource });
                const installed = await client.registration;
                client.scriptId = installed?.identifier || '';
                client.registration = null;
                if (stopped) {
                  await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: client.scriptId }).catch(() => {});
                  return;
                }
              } catch {}
              if (!canReloadClient(forceReload)) return;
              if (await maybeReloadForWorkbenchUnwrap(target.id, client)) {
                client.retryAfter = Date.now() + 15000;
                return;
              }
              if (stopped) return;
              if (forceReload) {
                await client.send('Runtime.evaluate', { expression: 'try{globalThis.__agyCompatNotice?.dispose?.();}catch{};try{delete globalThis.__agyNativeBootPending;delete globalThis.__agyCompatibilityError;delete globalThis.__agyCompatibilityErrorVersion;delete globalThis.__agyCompatibilityErrorBuildHash;delete globalThis.__agyCompatibilityErrorCount;delete globalThis.__agyCompatibilityBlocked;}catch{}' }).catch(() => {});
                if (stopped) return;
              }
              client.evaluation = client.send('Runtime.evaluate', { expression: nextSource });
              const restored = await client.evaluation;
              client.evaluation = null;
              if (stopped) return;
              if (restored.exceptionDetails) throw new Error(restored.exceptionDetails.text);
              client.retryAfter = Date.now() + 15000;
              status('已热更新原生控件');
            }
          }
        } catch (error) {
          closeClientSocket(clients.get(target.id));
          clients.delete(target.id);
          if (stopped) return;
          const sanitized = sanitizePollError(error);
          if (!hubError) hubError = sanitized || 'unknown error';
          nextMountErrors.set(target.id, error.message);
          status(sanitized || error.message);
        }
      });
      if (stopped) return;
      if (hubError) lastPollError = hubError;
      if (compatFailure) {
        const compatKey = `${compatFailure.clientVersion}|${compatFailure.error}`;
        if (compatKey !== lastLoggedCompatKey) {
          lastLoggedCompatKey = compatKey;
          const clientLabel = compatFailure.clientVersion ? ` (Antigravity ${compatFailure.clientVersion})` : '';
          status(`界面兼容失败${clientLabel}: ${compatFailure.error}`);
        }
        try { onCompatibilityError?.(compatFailure); } catch {}
      } else if (hubs.length && healthyHubs === hubs.length && !hubs.some(t => clients.get(t.id)?.compatBlockedInfo)) {
        if (lastLoggedCompatKey) lastLoggedCompatKey = '';
        try { onCompatibilityRecovered?.(); } catch {}
      }
      const noticeSettings = settings.get();
      if (compatBlockedClients.length > 0 && noticeSettings.enabled !== false) {
        let noticeUpdateState = null;
        try { noticeUpdateState = await resolveUpdateStatus(); } catch {}
        if (stopped) return;
        for (const entry of compatBlockedClients) {
          if (stopped) return;
          const payload = buildCompatNoticePayload(entry.client, noticeSettings, latestUpdateCheckSnapshot, noticeUpdateState);
          const signature = compatNoticeSignature(payload);
          if (entry.compatNoticeActive && entry.client.lastCompatNoticeSignature === signature) continue;
          if (!entry.compatNoticeActive) entry.client.compatNoticeInstalled = false;
          try {
            await syncCompatNoticeOnClient(entry.client, payload);
            entry.client.lastCompatNoticeSignature = signature;
          } catch { /* Retry on the next poll. */ }
        }
      }
      mountErrors = new Map(hubs.filter(target => nextMountErrors.has(target.id)).map(target => [target.id, nextMountErrors.get(target.id)]));
      const ids = new Set(hubs.map(t => t.id));
      for (const [id, client] of clients) if (!ids.has(id)) { closeClientSocket(client); clients.delete(id); }
      for (const key of [...unwrapReloadedTargets.keys()]) {
        const sep = key.indexOf(':');
        if (sep > 0 && !ids.has(key.slice(0, sep))) unwrapReloadedTargets.delete(key);
      }
      if (stopped || pendingModuleReplies) return;
      // Extra-target hooks exist only while their plugin is loaded; only load them when such a target exists.
      if (targets.some(t => t?.type === 'iframe')) await ensureModulesLoaded();
      if (stopped) return;
      await syncExtraTargets(targets);
      if (!stopped && !hubs.length) status('等待 Antigravity 窗口');
    } catch (error) {
      if (stopped) return;
      portReachable = false;
      matchedTargets = 0;
      mountErrors = new Map();
      lastPageTargets = [];
      const pollError = sanitizePollError(error);
      lastPollError = pollError || 'unknown error';
      status(pollError ? `等待 Antigravity 本地调试接口 (${pollError})` : '等待 Antigravity 本地调试接口');
      if (!debugPortReached && !clients.size && !isTransientTimeoutError(error)) {
        try { onMissingDebugPort?.(); } catch {}
      }
    }
    finally {
      polling = false;
      if (!stopped && reloadAfterModuleChange && !pendingModuleReplies) void poll();
    }
  };
  const poll = () => {
    if (stopped || polling) return Promise.resolve();
    const promise = pollInternal().finally(() => { if (activePoll === promise) activePoll = null; });
    activePoll = promise;
    return promise;
  };
  const timer = setInterval(poll, 4000);
  const initialPoll=poll();
  const stop = async ({purge=false}={}) => {
    stopped = true; clearInterval(timer);
    try { stopController.abort(); } catch {}
    for (const client of [...pendingProbes]) {
      if (!client.registration) closeClientSocket(client);
    }
    if (nativeMountDiagnostics === publishedDiagnostics) nativeMountDiagnostics = undefined;
    // Plugins list the localStorage keys they own; a purge removes exactly those.
    const purgeKeys = bus.runSync('window.purge', [], {}).filter(key => typeof key === 'string' && key);
    const purgePage = async client => {
      const { result } = await client.send('Runtime.evaluate', { expression: 'globalThis', returnByValue: false }, 500);
      if (!result?.objectId) return;
      try {
        await client.send('Runtime.callFunctionOn', {
          objectId: result.objectId,
          functionDeclaration: `async function(keys, origin) {
            if (location.origin !== origin) return;
            if (location.pathname === '/powertools') await globalThis.__agyNativeAdapter?.router()?.navigate({to:'/customizations'});
            for (const key of keys) localStorage.removeItem(key);
          }`,
          arguments: [{ value: purgeKeys }, { value: client.origin }],
          awaitPromise: true
        }, 500);
      } finally {
        await client.send('Runtime.releaseObject', { objectId: result.objectId }, 500).catch(() => {});
      }
    };
    const settleCleanup = (sends, timeoutMs = 2000) => {
      if (!sends.length) return Promise.resolve();
      let cleanupTimer;
      return Promise.race([
        Promise.allSettled(sends),
        new Promise(resolve => { cleanupTimer = setTimeout(resolve, timeoutMs); cleanupTimer.unref?.(); })
      ]).finally(() => clearTimeout(cleanupTimer));
    };
    const removeScript = async client => {
      try {
        const identifier = client.scriptId || (await client.registration)?.identifier;
        if (typeof identifier === 'string' && identifier.trim()) {
          await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
        }
      } catch {}
    };
    const disposePage = async client => {
      if (client.evaluation) await settleCleanup([client.evaluation], 500);
      try { await client.send('Fetch.disable').catch(() => {}); } catch {}
      if (purge) {
        try {
          await settleCleanup([purgePage(client)], 500);
        } catch {}
      }
      if (client.compatBlockedInfo || client.lastCompatNoticeSignature || client.compatNoticeInstalled) {
        client.compatBlockedInfo = null;
        client.lastCompatNoticeSignature = '';
        client.compatNoticeInstalled = false;
        try { await settleCleanup([client.send('Runtime.evaluate', { expression: disposeCompatNoticeExpression(client.origin ? { origin: client.origin } : {}) })], 500); } catch {}
      }
      try { await client.send('Runtime.evaluate', { expression: 'globalThis.__agyPowertools?.dispose()' }); } catch {}
    };
    const cleanupTracked = async () => {
      const currentClients = [...clients.values()];
      const currentExtras = [...extraClients.values()];
      clients.clear();
      extraClients.clear();
      for (const client of currentClients) {
        try { client.contextAbort?.abort(); } catch {}
      }
      await settleCleanup([
        ...currentClients.flatMap(client => [removeScript(client), disposePage(client)]),
        ...currentExtras.map(entry => disposeExtraTarget(entry))
      ]);
      for (const client of currentClients) closeClientSocket(client);
    };
    await cleanupTracked();
    if (activePoll) {
      let pollTimer;
      try {
        await Promise.race([
          activePoll.catch(() => {}),
          new Promise(resolve => { pollTimer = setTimeout(resolve, 1000); })
        ]);
      } finally {
        clearTimeout(pollTimer);
      }
    }
    await cleanupTracked();
    await closeWslBridge();
    if (syncingModules) await syncingModules.catch(() => {});
    await bus.clear();
    releaseCoreMobileLinkSettings();
    loadedModules.clear();
    // A caller-supplied bridge has no plugin to close it; plugin-provided ones close on unload above.
    if (remoteTelemetry) await remoteTelemetry.close?.();
  };
  // The registry calls this before deleting a plugin; exposed for hosts that pass their own registry.
  stop.stopModule = stopModule;
  // Settings written outside a window request (e.g. the sidecar web UI's on/off switch) reach plugins the same way.
  stop.settingsChanged = (prev, patch) => {
    try { moduleRegistry.syncIntegrations?.(); } catch {}
    const next = settings.get();
    bus.runSync('settings.changed', next, { prev, patch });
    if (prev?.enabled !== next.enabled || prev?.language !== next.language) {
      void stop.syncCompatNotice?.().catch(() => {});
    }
  };
  stop.syncCompatNotice = async ({ force = false, updateCheck = null } = {}) => {
    if (stopped) return;
    if (updateCheck) recordUpdateCheckSnapshot(updateCheck);
    const tracked = [...clients.values()].filter(client => client.compatBlockedInfo);
    if (!tracked.length) return;
    const cur = settings.get();
    if (cur.enabled === false) {
      for (const client of tracked) {
        client.lastCompatNoticeSignature = '';
        client.compatNoticeInstalled = false;
        try { await client.send('Runtime.evaluate', { expression: disposeCompatNoticeExpression(client.origin ? { origin: client.origin } : {}) }); } catch {}
      }
      return;
    }
    let noticeUpdateState = null;
    try { noticeUpdateState = await resolveUpdateStatus(); } catch {}
    if (stopped) return;
    const latest = settings.get();
    if (latest.enabled === false) {
      for (const client of tracked) {
        client.lastCompatNoticeSignature = '';
        client.compatNoticeInstalled = false;
        try { await client.send('Runtime.evaluate', { expression: disposeCompatNoticeExpression(client.origin ? { origin: client.origin } : {}) }); } catch {}
      }
      return;
    }
    for (const client of [...clients.values()]) {
      if (stopped) return;
      if (!client.compatBlockedInfo) continue;
      const payload = buildCompatNoticePayload(client, latest, latestUpdateCheckSnapshot, noticeUpdateState);
      const signature = compatNoticeSignature(payload);
      if (!force && client.lastCompatNoticeSignature === signature) continue;
      try {
        await syncCompatNoticeOnClient(client, payload);
        client.lastCompatNoticeSignature = signature;
      } catch {}
    }
  };
  stop.fork = async (conversationId, stepIndex = -1) => {
    for (const client of clients.values()) {
      const result = await client.send('Runtime.evaluate', {
        expression: `globalThis.__agyNativeAdapter.fork(${JSON.stringify(conversationId)},${JSON.stringify(stepIndex)})`,
        awaitPromise: true, returnByValue: true
      });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    }
    throw new Error('请先打开 Antigravity 会话窗口');
  };
  stop.ready=initialPoll;
  stop.check=poll;
  stop.health=async()=>{
    await initialPoll;
    const entries = [...clients];
    const discovery = { portReachable, matchedTargets, pageTargets: lastPageTargets };
    const failures = new Map(mountErrors);
    const results = new Map();
    await forEachTarget(entries, async ([id, client]) => {
      try {
        const result = await client.send('Runtime.evaluate', {
          expression: `({version:globalThis.__agyPowertools?.version,healthy:globalThis.__agyPowertools?.status?.healthy,mounted:globalThis.__agyPowertools?.status?.mounted,conversationId:globalThis.__agyPowertools?.status?.conversationId||'',compatibilityError:globalThis.__agyCompatibilityError||'',needsReload:globalThis.__agyCompatibilityNeedsReload===true,renderError:globalThis.__agyPowertools?.status?.error||'',bootPending:Boolean(globalThis.__agyNativeBootPending||globalThis.__agyPowertoolsPending||document.readyState==='loading'),clientVersion:navigator.userAgent.match(/Antigravity\\/([0-9.]+)/)?.[1]||''})`,
          returnByValue: true
        });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
        results.set(id, result.result?.value);
      } catch (error) {
        failures.set(id, error.message);
      }
    });
    let compatibilityError = '', clientVersion = '', mountedCount = 0, needsReload = false;
    const windows = [];
    for (const [id, client] of entries) {
      if (!results.has(id)) continue;
      const value = results.get(id);
      const healthy = Boolean(value?.version === pluginVersion && value?.healthy);
      if (value?.clientVersion && !clientVersion) clientVersion = String(value.clientVersion);
      if (healthy) mountedCount++;
      else if (value?.compatibilityError || !value?.bootPending) {
        if (value?.compatibilityError && !compatibilityError) {
          compatibilityError = String(value.compatibilityError);
          needsReload = value.needsReload === true;
        }
        failures.set(id, value?.compatibilityError || value?.renderError || '原生界面尚未挂载');
      }
      windows.push({
        sshHost: client.windowClass?.host || null,
        healthy,
        mounted: Number(value?.mounted) || 0,
        conversationId: String(value?.conversationId || '')
      });
    }
    const diagnostics = {
      portReachable: discovery.portReachable,
      matchedTargets: discovery.matchedTargets,
      mountedCount: discovery.portReachable ? mountedCount : 0,
      failedCount: discovery.portReachable ? failures.size : 0,
      firstError: discovery.portReachable ? redactSensitiveText(failures.values().next().value || '') : ''
    };
    if (!stopped) nativeMountDiagnostics = publishedDiagnostics = diagnostics;
    return {
      healthy: mountedCount > 0,
      compatibilityError: mountedCount ? '' : redactSensitiveText(compatibilityError),
      needsReload: !mountedCount && needsReload,
      clientVersion,
      connected: entries.length > 0,
      debugPortReached,
      lastPollError,
      windows,
      pageTargets: discovery.pageTargets,
      ...diagnostics
    };
  };
  return stop;
}
