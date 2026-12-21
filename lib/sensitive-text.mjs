// Redact credentials, tokens, and private keys from diagnostic text.
// Adapted from WhiteBr1ck/agy-powertools lib/sensitive-text.mjs (#570/#571), MIT.
export function redactSensitiveText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const PRIVATE_KEY_RE = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/gi;
  const BEARER_RE = /\bBearer[ \t]+[^\s"'`<>]+/gi;
  const BASIC_AUTH_RE = /(\b(?:Proxy-)?Authorization["']?[ \t]*[:=][ \t]*["']?Basic[ \t]+)[A-Za-z0-9+/=._~-]+/gi;
  const STANDALONE_BASIC_RE = /\b(Basic[ \t]+)([A-Za-z0-9+/=]{8,})/gi;
  const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
  const TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|ya29\.[A-Za-z0-9._-]{8,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g;
  // Antigravity 2.42 puts one-time UI bootstrap tokens in URLs (#t=, csrf, cloud access tokens) and language_server args.
  const BOOTSTRAP_PARAM_RE = /([?&#](?:csrf|_workstationAccessToken|_cloudshellAccessToken)=|#(?:[^#\s"'`<>]*?&)?t=)[^&#\s"'`<>]+/gi;
  const BOOTSTRAP_ARG_RE = /(--(?:extension_server_)?csrf_token|--host_bridge_token)([ \t]+|=)[^\s"'`<>]+/gi;
  const CREDENTIAL_URL_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"'`<>]+@/gi;
  const CREDENTIAL_VALUE_RE = /((?:\b|(?<=_))(?:api[_-]?key|(?:access|refresh|auth|id)[_-]?token|client[_-]?secret|secret[_-]?(?:access[_-]?)?key|private[_-]?key|password|passwd|token|secret)["']?[ \t]*[:=][ \t]*)(?:Bearer[ \t]+)?("(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^\s"'`,;\[\]{}<>]+)/gi;
  return raw
    .replace(PRIVATE_KEY_RE, '<redacted>')
    .replace(BEARER_RE, 'Bearer <redacted>')
    .replace(BASIC_AUTH_RE, '$1<redacted>')
    .replace(STANDALONE_BASIC_RE, (match, prefix, token) => (
      /[0-9+/=._~-]/.test(token) || (/[a-z]/.test(token) && /[A-Z]/.test(token)) ? `${prefix}<redacted>` : match
    ))
    .replace(JWT_RE, '<redacted>')
    .replace(BOOTSTRAP_PARAM_RE, '$1<redacted>')
    .replace(BOOTSTRAP_ARG_RE, '$1$2<redacted>')
    .replace(CREDENTIAL_VALUE_RE, '$1<redacted>')
    .replace(CREDENTIAL_URL_RE, '$1***@')
    .replace(TOKEN_RE, '<redacted>');
}
