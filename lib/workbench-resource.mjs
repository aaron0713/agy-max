// In-memory CDP Fetch response patcher for Antigravity's /main.js bundle.
// Keeps app.asar untouched on disk and falls back via Fetch.continueRequest on any mismatch.

// 2.41 prefers the native menu label when it is present. Preserve that fallback even without a translator.
const MENU_SERIALIZER_RE = /\(a,b,c="cmi"\)\{return a\.map\(\(d,f\)=>\{f=d\.id\|\|`\$\{c\}-\$\{f\}`;d\.onClick&&b\.set\(f,d\.onClick\);var g=\{id:f,label:(?<label>(?:d\.nativeLabel\?\?)?d\.label),/g;

const DARK_SEED_RE = /(?<![\w$])(?<seed>[\w$]+)=\{background:"#070708",foreground:"#FFFFFF",primary:"#2F71E3"\}/g;
const LIGHT_SEED_RE = /(?<![\w$])(?<seed>[\w$]+)=\{background:"#FFFFFF",foreground:"#0A0A0C",primary:"#2F75C3"\}/g;
const PALETTE_APPLY_RE = /(?<![\w$])(?<values>[\w$]+)=(?<isDefault>[\w$]+(?:\[(?<mode>[\w$]+)\]\.includes\([\w$]+\[\k<mode>\]\?\?""\)|\((?<mode2>[\w$]+),[\w$]+\[\k<mode2>\]\)))\?[\w$]+\((?<custom>[\w$]+),\s*(?:\k<mode>|\k<mode2>)\):\k<custom>\?\?\{\};(?<apply>[\w$]+\((?:[\w$]+,){3}\k<values>\);)/g;
const LIVE_SUMMARY_RE = /(className:"text-muted-foreground truncate min-w-0")\},([\w$]+\),dataTestId:"worked-for-collapsible",defaultExpanded:[\w$]+,isActive:([\w$]+)\b)/;
// Raise Antigravity 2.41+ /i18n/<locale>.json fetch timeout floor (default 1.5s-3s drops slow SSH tunnels) without extending the feature-flag wait.
const I18N_CATALOG_MIN_TIMEOUT_MS = 30000;
// Bind the timeout to the request options used by this exact fetch and HTTP warning.
// The optional try block and wrapper calls are emitted by the 2.41 compiler.
const I18N_CATALOG_TIMEOUT_RE = /(?<prefix>\b(?<opts>[\w$]+)\.signal\s*=\s*)AbortSignal\.timeout\(\s*(?<ms>[\w$]+)\s*\)(?=\s*\)?\s*;\s*(?:try\s*\{\s*)?(?:let|var|const)\s+(?<res>[\w$]+)\s*=\s*(?:[\w$]+\(\s*)?await\s+(?:[\w$]+\(\s*)?[\w$]+\(\s*[\w$]+\s*,\s*\k<opts>\s*\)\s*\){0,2}\s*;\s*if\s*\(\s*!\k<res>\.ok\s*\)\s*return\s+console\.warn\([`"']\[i18n\] Failed to fetch catalog for locale\b)/g;
const IIFE_WRAPPER_RE = /^(\s*)\(function\(\)\{(\s*(?:['"]use strict['"];\s*)?)([\s\S]*)\}\)\.call\(this\);?(?=\s*(?:\/\/#[^\r\n]*)?\s*$)/;

const STRIP_RESPONSE_HEADER_RE = /^(?:content-length|content-encoding|transfer-encoding|etag|content-md5|digest|cache-control)$/i;

function uniqueMatch(source, pattern) {
  const iter = source.matchAll(pattern);
  const first = iter.next().value;
  return first && iter.next().done ? first : undefined;
}

export function patchWorkbenchScript(source) {
  if (typeof source !== 'string' || !source) {
    return { body: String(source || ''), iifeUnwrapped: false, darkPresetPatched: false, menuPatched: false, liveSummaryPatched: false, i18nTimeoutPatched: false };
  }
  let body = source;
  const iifeUnwrapped = IIFE_WRAPPER_RE.test(body);
  if (iifeUnwrapped) {
    // Antigravity 2.39+ wraps /main.js in Closure's IIFE isolation; restore classic global declarations while preserving strict prologue.
    body = body.replace(IIFE_WRAPPER_RE, '$1$2globalThis.__agyWorkbenchUnwrapped=!0;$3');
  }
  const darkSeed = uniqueMatch(body, DARK_SEED_RE);
  const lightSeed = uniqueMatch(body, LIGHT_SEED_RE);
  const renderer = uniqueMatch(body, PALETTE_APPLY_RE);
  const darkPresetPatched = Boolean(darkSeed && renderer);
  const menu = uniqueMatch(body, MENU_SERIALIZER_RE);
  const menuPatched = Boolean(menu);

  const beforeSummary = body;
  body = body.replace(LIVE_SUMMARY_RE, '$1,"data-agy-live-summary":$3?"":void 0},$2');
  const liveSummaryPatched = body !== beforeSummary;

  if (darkPresetPatched) {
    const { isDefault, values, apply } = renderer.groups;
    const mode = renderer.groups.mode || renderer.groups.mode2;
    const defaultBackground = (appearance, seedVar) =>
      `if(${mode}==="${appearance}"&&${isDefault}&&!${values}.background)${values}={...${values},background:${seedVar}.background};`;
    const withBackground = (match, index, fallbackHex) => {
      const getter = `get background(){return globalThis.__agyOpticsPaletteCanvas?.[${index}]??${JSON.stringify(fallbackHex)}}`;
      return match[0].replace(/background:"#[0-9A-Fa-f]+"/, () => getter);
    };
    let useSeed = defaultBackground('dark', darkSeed.groups.seed);
    if (lightSeed) {
      useSeed += defaultBackground('light', lightSeed.groups.seed);
      body = body.replace(lightSeed[0], () => withBackground(lightSeed, 0, '#FFFFFF'));
    }
    body = body
      .replace(darkSeed[0], () => withBackground(darkSeed, 1, '#070708'))
      .replace(renderer[0], () => renderer[0].slice(0, -apply.length) + useSeed + apply);
  }

  if (menuPatched) {
    const { label } = menu.groups;
    const fallback = label.includes('??') ? `(${label})` : label;
    body = body.replace(menu[0], () => menu[0].replace(`label:${label},`,
      `label:globalThis.__agyMenuLabel?.(d.id,${label})??${fallback},`));
  }

  const i18nTimeout = uniqueMatch(body, I18N_CATALOG_TIMEOUT_RE);
  const i18nTimeoutPatched = Boolean(i18nTimeout);
  if (i18nTimeoutPatched) {
    const { ms, prefix } = i18nTimeout.groups;
    body = body.slice(0, i18nTimeout.index)
      + prefix + `AbortSignal.timeout(Math.max(${ms},${I18N_CATALOG_MIN_TIMEOUT_MS}))`
      + body.slice(i18nTimeout.index + i18nTimeout[0].length);
  }

  return { body, iifeUnwrapped, darkPresetPatched, menuPatched, liveSummaryPatched, i18nTimeoutPatched };
}

// Antigravity 2.41+ serves the bundle as /main.js?v=<build>; match origin + path and ignore the cache-busting query.
export function isWorkbenchScriptUrl(url, targetUrl) {
  if (!url || !targetUrl) return false;
  try {
    const a = new URL(url);
    const b = new URL(targetUrl);
    return (b.protocol === 'http:' || b.protocol === 'https:') && a.origin === b.origin && a.pathname === '/main.js' && a.pathname === b.pathname;
  } catch {
    return false;
  }
}

function headerValue(headers, targetName) {
  const want = targetName.toLowerCase();
  if (Array.isArray(headers)) {
    for (const h of headers) {
      if (h && typeof h.name === 'string' && h.name.toLowerCase() === want && typeof h.value === 'string') return h.value;
    }
    return '';
  }
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === want && typeof v === 'string') return v;
    }
  }
  return '';
}

function responseEtag(event) {
  const resTag = headerValue(event?.responseHeaders, 'etag').trim();
  // A request validator identifies the old cached script, only a 304 confirms it is still current.
  const tag = resTag || (event?.responseStatusCode === 304 ? headerValue(event?.request?.headers, 'if-none-match').trim() : '');
  return /^(?:W\/)?"[^"\s,]+"$/.test(tag) ? tag : '';
}

export async function interceptWorkbenchMainScript(client, event, targetUrl, { onWarning, resolveByEtag, bodyTimeoutMs } = {}) {
  const requestId = event?.requestId;
  if (!requestId || typeof client?.send !== 'function') return false;
  const id = { requestId };
  let fulfilled = false;
  try {
    const status = event.responseStatusCode;
    if (
      !isWorkbenchScriptUrl(event.request?.url, targetUrl)
      || event.request?.method !== 'GET'
      || (status !== 200 && !(status === 304 && typeof resolveByEtag === 'function'))
    ) {
      return false;
    }
    let rawScript = '';
    if (status === 304) {
      const etag = responseEtag(event);
      if (!etag) return false;
      const resolved = await resolveByEtag(etag);
      if (typeof resolved !== 'string' || !resolved) return false;
      rawScript = resolved;
    } else {
      const response = bodyTimeoutMs != null
        ? await client.send('Fetch.getResponseBody', id, bodyTimeoutMs)
        : await client.send('Fetch.getResponseBody', id);
      if (!response || typeof response.body !== 'string') return false;
      rawScript = response.base64Encoded
        ? Buffer.from(response.body, 'base64').toString('utf8')
        : response.body;
    }
    const { body, darkPresetPatched, menuPatched } = patchWorkbenchScript(rawScript);
    if (!darkPresetPatched || !menuPatched) {
      const skipped = [
        !darkPresetPatched && '默认深浅预设联动',
        !menuPatched && '系统右键菜单翻译'
      ].filter(Boolean).join('、');
      onWarning?.(`/main.js 部分可选钩子未命中，已自动跳过：${skipped}`);
    }
    if (body === rawScript) return false;
    const responseHeaders = (Array.isArray(event.responseHeaders) ? event.responseHeaders : [])
      .filter(h => h && typeof h.name === 'string' && !STRIP_RESPONSE_HEADER_RE.test(h.name));
    if (!responseHeaders.some(h => h.name.toLowerCase() === 'content-type')) {
      responseHeaders.push({ name: 'Content-Type', value: 'text/javascript; charset=utf-8' });
    }
    responseHeaders.push({ name: 'Cache-Control', value: 'no-store' });
    await client.send('Fetch.fulfillRequest', {
      requestId,
      responseCode: 200,
      responseHeaders,
      body: Buffer.from(body, 'utf8').toString('base64')
    });
    fulfilled = true;
    return true;
  } finally {
    if (!fulfilled) {
      await client.send('Fetch.continueRequest', id).catch(() => {});
    }
  }
}
