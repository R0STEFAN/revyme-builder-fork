// evidence-sanitize.ts — Sanitize DOM/HTML evidence, URL attributes, and debug trace payloads.
// Pure leaf module in src/shared/: zero upward imports from canvas/editor/code.

const REDACTED = '[redacted]';
const DEFAULT_MAX_URL_LEN = 512;
const DEFAULT_MAX_HTML_BYTES = 4096;
const DEFAULT_MAX_TRACE_STR_LEN = 512;
const MAX_TRACE_DEPTH = 20;

const DANGEROUS_URL_SCHEME_RE = /^(?:data|blob|javascript|vbscript):/i;
const SENSITIVE_PARAM_WORDS = new Set([
  'token',
  'secret',
  'secrets',
  'password',
  'passwd',
  'pwd',
  'authorization',
  'auth',
  'cookie',
  'cookies',
  'session',
  'sid',
  'sig',
  'signature',
  'credential',
  'credentials',
  'bearer',
  'jwt',
  'apikey',
  'privatekey',
  'accesskey',
  'secretkey',
  'clientsecret',
  'passphrase',
  'code',
  'oauth',
  'csrf',
  'xsrf',
]);

const SENSITIVE_KEY_WORDS = new Set([
  'token',
  'secret',
  'secrets',
  'password',
  'passwd',
  'pwd',
  'authorization',
  'auth',
  'cookie',
  'cookies',
  'session',
  'credential',
  'credentials',
  'bearer',
  'jwt',
  'apikey',
  'privatekey',
  'accesskey',
  'secretkey',
  'clientsecret',
  'passphrase',
  'csrf',
  'xsrf',
]);

const SENSITIVE_KEY_PREFIX_BEFORE_KEY = new Set([
  'api',
  'private',
  'access',
  'secret',
  'client',
  'signing',
  'encryption',
  'master',
  'auth',
  'session',
  'ssh',
  'pgp',
  'rsa',
]);

const SENSITIVE_KEY_PREFIX_BEFORE_TOKENS = new Set([
  'auth',
  'access',
  'refresh',
  'session',
  'csrf',
  'xsrf',
  'api',
  'oauth',
  'bearer',
  'id',
]);

const SENSITIVE_HASH_FRAGMENT_RE =
  /^#(?:[^#]*&)?(?:access_token|id_token|refresh_token|token|secret|password|passwd|code|api_key|apikey|client_secret)=/i;

const EMBEDDED_DANGEROUS_URI_RE =
  /(?:data:(?:[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+|[,;])[^\s"'`<>()]*|blob:(?:https?:\/\/|null\/|file:\/\/|\/)[^\s"'`<>()]*|javascript:[^\s"'`<>()]*|vbscript:[^\s"'`<>()]*)/gi;

const EMBEDDED_CREDENTIAL_URL_RE = /https?:\/\/[^\s/@"'<>]+@[^\s"'<>]+/gi;
const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi;
const KNOWN_TOKEN_PREFIX_TEST_RE = /\b(?:sk_live|sk_test|pk_live|ghp|gho|ghu|ghs|glpat|xox[baprs]|AIza)[_-]?[A-Za-z0-9_-]{12,}\b/;
const KNOWN_TOKEN_PREFIX_RE = /\b(?:sk_live|sk_test|pk_live|ghp|gho|ghu|ghs|glpat|xox[baprs]|AIza)[_-]?[A-Za-z0-9_-]{12,}\b/g;
const INLINE_SECRET_KV_RE =
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd)\s*([:=])\s*(?:"[^"]+"|'[^']+'|[^\s,;]+)/gi;

const MAYBE_SENSITIVE_STRING_FAST_RE = /[:@=]|Bearer\s/i;

function splitKeySegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isSensitiveKey(key: string, includeUrlParams = false): boolean {
  const segments = splitKeySegments(key);
  if (segments.length === 0) return false;
  const wordSet = includeUrlParams ? SENSITIVE_PARAM_WORDS : SENSITIVE_KEY_WORDS;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (wordSet.has(seg)) return true;
    if (seg === 'key' && i > 0 && SENSITIVE_KEY_PREFIX_BEFORE_KEY.has(segments[i - 1])) return true;
    if (seg === 'tokens' && i > 0 && SENSITIVE_KEY_PREFIX_BEFORE_TOKENS.has(segments[i - 1])) return true;
    if (seg === 'amz' && i + 1 < segments.length && (segments[i + 1] === 'signature' || segments[i + 1] === 'credential' || segments[i + 1] === 'security')) {
      return true;
    }
  }
  return false;
}

function truncateText(str: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (str.length <= maxLen) return str;
  if (maxLen <= 3) return str.slice(0, maxLen);
  let cut = maxLen - 3;
  // Avoid leaving an unpaired high surrogate at the truncation boundary.
  const lastCode = str.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return str.slice(0, cut) + '...';
}

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(str: string): number {
  if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
    return Buffer.byteLength(str, 'utf8');
  }
  if (textEncoder) {
    return textEncoder.encode(str).length;
  }
  let bytes = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 0x7f) bytes += 1;
    else if (cp <= 0x7ff) bytes += 2;
    else if (cp >= 0xd800 && cp <= 0xdfff) bytes += 3;
    else if (cp <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

function truncateUtf8Bytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (str.length * 3 <= maxBytes || utf8ByteLength(str) <= maxBytes) return str;
  const suffix = maxBytes > 3 ? '...' : '';
  const budget = maxBytes - suffix.length;
  let out = '';
  let used = 0;
  for (const ch of str) {
    const code = ch.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const chBytes = utf8ByteLength(ch);
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return out + suffix;
}

function sanitizeQueryString(rawSearch: string): string {
  if (!rawSearch || rawSearch === '?') return rawSearch;
  const body = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  const parts = body.split('&').map((part) => {
    const eqIdx = part.indexOf('=');
    const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx);
    let decodedKey = rawKey;
    try {
      decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch {
      // Keep rawKey if malformed percent-encoding.
    }
    if (decodedKey && isSensitiveKey(decodedKey, true)) {
      return `${rawKey}=${REDACTED}`;
    }
    return part;
  });
  return `?${parts.join('&')}`;
}

/**
 * Sanitize a URL attribute value (`href`, `src`, `poster`, etc.):
 * - Redacts `data:`, `blob:`, `javascript:`, `vbscript:` schemes to `'[redacted]'`.
 * - Strips username/password, query string, and hash from URLs carrying credentials.
 * - Preserves clean relative paths (`/about`, `#anchor`) while redacting sensitive query/hash params.
 * - Truncates excessively long URLs cleanly.
 */
export function sanitizeUrlAttribute(value: string, maxLen = DEFAULT_MAX_URL_LEN): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';

  const schemeProbe = trimmed.replace(/[\u0000-\u0020]+/g, '');
  if (DANGEROUS_URL_SCHEME_RE.test(schemeProbe)) {
    return REDACTED;
  }

  let result: string;
  const isProtocolRelative = trimmed.startsWith('//') && !trimmed.startsWith('///');
  const hasSchemeAuthority = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);

  if (isProtocolRelative || hasSchemeAuthority) {
    try {
      const parsed = new URL(isProtocolRelative ? `https:${trimmed}` : trimmed);
      if (parsed.username || parsed.password) {
        parsed.username = '';
        parsed.password = '';
        parsed.search = '';
        parsed.hash = '';
        const clean = parsed.toString();
        result = isProtocolRelative ? clean.replace(/^https:/, '') : clean;
      } else {
        const cleanSearch = parsed.search ? sanitizeQueryString(parsed.search) : '';
        const cleanHash = parsed.hash && SENSITIVE_HASH_FRAGMENT_RE.test(parsed.hash) ? '' : parsed.hash;
        if (isProtocolRelative) {
          result = `//${parsed.host}${parsed.pathname}${cleanSearch}${cleanHash}`;
        } else {
          const origin = parsed.origin !== 'null' ? parsed.origin : `${parsed.protocol}//${parsed.host}`;
          result = `${origin}${parsed.pathname}${cleanSearch}${cleanHash}`;
        }
      }
    } catch {
      const credMatch = trimmed.match(/^([a-z][a-z0-9+.-]*:\/\/|\/\/)[^/@?#\s]+@([^?#]*)/i);
      if (credMatch) {
        result = `${credMatch[1]}${credMatch[2]}`;
      } else {
        result = sanitizeRelativeUrlParts(trimmed);
      }
    }
  } else {
    result = sanitizeRelativeUrlParts(trimmed);
  }

  return truncateText(result, maxLen);
}

function sanitizeRelativeUrlParts(raw: string): string {
  const hashIdx = raw.indexOf('#');
  const beforeHash = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
  const rawHash = hashIdx === -1 ? '' : raw.slice(hashIdx);
  const cleanHash = rawHash && SENSITIVE_HASH_FRAGMENT_RE.test(rawHash) ? '' : rawHash;

  const qIdx = beforeHash.indexOf('?');
  const pathPart = qIdx === -1 ? beforeHash : beforeHash.slice(0, qIdx);
  const rawSearch = qIdx === -1 ? '' : beforeHash.slice(qIdx);
  const cleanSearch = rawSearch ? sanitizeQueryString(rawSearch) : '';

  return `${pathPart}${cleanSearch}${cleanHash}`;
}

function isSensitiveHtmlAttrName(attrName: string): boolean {
  const lower = attrName.toLowerCase();
  if (lower.startsWith('data-')) {
    return /(?:key|token|secret|auth|password|passwd|credential|session|cookie)/i.test(lower);
  }
  if (lower === 'authorization' || lower === 'proxy-authorization' || lower === 'api-key' || lower === 'apikey') {
    return true;
  }
  if (lower.startsWith('x-')) {
    return /(?:key|token|secret|auth)/i.test(lower);
  }
  return false;
}

const URL_HTML_ATTRS = new Set(['src', 'href', 'poster', 'xlink:href', 'action', 'formaction']);

function sanitizeSrcsetValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const sanitizedParts: string[] = [];
  let idx = 0;

  while (idx < trimmed.length) {
    while (idx < trimmed.length && (trimmed[idx] === ',' || /\s/.test(trimmed[idx]))) idx++;
    if (idx >= trimmed.length) break;

    let url = '';
    const rest = trimmed.slice(idx);
    if (DANGEROUS_URL_SCHEME_RE.test(rest)) {
      const wsIdx = rest.search(/\s/);
      if (wsIdx === -1) {
        url = rest;
        idx = trimmed.length;
      } else {
        url = rest.slice(0, wsIdx);
        idx += wsIdx;
      }
    } else {
      const endMatch = rest.match(/[\s,]/);
      if (!endMatch || endMatch.index === undefined) {
        url = rest;
        idx = trimmed.length;
      } else {
        url = rest.slice(0, endMatch.index);
        idx += endMatch.index;
      }
    }

    while (idx < trimmed.length && /\s/.test(trimmed[idx])) idx++;
    let descriptor = '';
    if (idx < trimmed.length && trimmed[idx] !== ',') {
      const descMatch = trimmed.slice(idx).match(/^(\d+(?:\.\d+)?[wx])/i);
      if (descMatch) {
        descriptor = descMatch[1];
        idx += descriptor.length;
      }
    }
    while (idx < trimmed.length && /\s/.test(trimmed[idx])) idx++;
    if (idx < trimmed.length && trimmed[idx] === ',') idx++;

    const cleanUrl = sanitizeUrlAttribute(url);
    if (cleanUrl === REDACTED) {
      sanitizedParts.push(REDACTED);
    } else if (cleanUrl) {
      sanitizedParts.push(descriptor ? `${cleanUrl} ${descriptor}` : cleanUrl);
    }
  }

  if (sanitizedParts.length === 0) return '';
  if (sanitizedParts.every((p) => p === REDACTED)) return REDACTED;
  return sanitizedParts.join(', ');
}

function sanitizeInlineCssUrls(styleValue: string): string {
  return styleValue.replace(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/gi,
    (_match, dq?: string, sq?: string, bare?: string) => {
      const inner = (dq ?? sq ?? bare ?? '').trim();
      const clean = sanitizeUrlAttribute(inner);
      return `url(${clean})`;
    },
  );
}

interface ParsedHtmlAttr {
  leadingWs: string;
  name: string;
  hasEq: boolean;
  quote: '"' | "'" | '';
  value: string;
}

function parseTagAttributes(rawAttrs: string): ParsedHtmlAttr[] {
  const attrs: ParsedHtmlAttr[] = [];
  let i = 0;
  while (i < rawAttrs.length) {
    const wsStart = i;
    while (i < rawAttrs.length && /\s/.test(rawAttrs[i])) i++;
    const leadingWs = rawAttrs.slice(wsStart, i);
    if (i >= rawAttrs.length) break;

    const nameStart = i;
    while (i < rawAttrs.length && !/[\s=/>]/.test(rawAttrs[i])) i++;
    const name = rawAttrs.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }

    let j = i;
    while (j < rawAttrs.length && /\s/.test(rawAttrs[j])) j++;
    if (rawAttrs[j] !== '=') {
      attrs.push({ leadingWs, name, hasEq: false, quote: '', value: '' });
      i = j;
      continue;
    }

    j++; // skip '='
    while (j < rawAttrs.length && /\s/.test(rawAttrs[j])) j++;
    let quote: '"' | "'" | '' = '';
    let value = '';
    if (rawAttrs[j] === '"' || rawAttrs[j] === "'") {
      quote = rawAttrs[j] as '"' | "'";
      j++;
      const valStart = j;
      while (j < rawAttrs.length && rawAttrs[j] !== quote) j++;
      value = rawAttrs.slice(valStart, j);
      if (rawAttrs[j] === quote) j++;
    } else {
      const valStart = j;
      while (j < rawAttrs.length && !/[\s>]/.test(rawAttrs[j])) j++;
      value = rawAttrs.slice(valStart, j);
    }

    attrs.push({ leadingWs, name, hasEq: true, quote, value });
    i = j;
  }
  return attrs;
}

function isSensitiveInputAttrs(attrs: ParsedHtmlAttr[]): boolean {
  for (const attr of attrs) {
    const lower = attr.name.toLowerCase();
    const val = attr.value.trim();
    if (lower === 'type' && val.toLowerCase() === 'password') return true;
    if (
      (lower === 'name' || lower === 'id' || lower === 'autocomplete' || lower === 'aria-label') &&
      /(?:password|passwd|pwd|secret|token|api[_-]?key|credential|private[_-]?key|access[_-]?key)/i.test(val)
    ) {
      return true;
    }
  }
  return false;
}

function sanitizeTagAttributes(tagName: string, rawAttrs: string): string {
  const attrs = parseTagAttributes(rawAttrs);
  if (attrs.length === 0) return rawAttrs;

  const isSensitiveInput = tagName.toLowerCase() === 'input' && isSensitiveInputAttrs(attrs);
  let out = '';

  for (const attr of attrs) {
    out += attr.leadingWs + attr.name;
    if (!attr.hasEq) continue;

    const lower = attr.name.toLowerCase();
    let nextVal = attr.value;
    let quote: '"' | "'" | '' = attr.quote || '"';

    if (isSensitiveHtmlAttrName(lower) || (isSensitiveInput && lower === 'value')) {
      nextVal = REDACTED;
    } else if (URL_HTML_ATTRS.has(lower)) {
      nextVal = sanitizeUrlAttribute(attr.value);
    } else if (lower === 'srcset') {
      nextVal = sanitizeSrcsetValue(attr.value);
    } else if (lower === 'style') {
      nextVal = sanitizeInlineCssUrls(attr.value);
    } else {
      quote = attr.quote;
    }

    out += quote ? `=${quote}${nextVal}${quote}` : `=${nextVal}`;
  }

  const trailingMatch = rawAttrs.match(/\s+$/);
  if (trailingMatch && !/\s$/.test(out)) {
    out += trailingMatch[0];
  }
  return out;
}

/**
 * Sanitize an outerHTML snippet for safe inclusion in AI/debug evidence:
 * - Redacts sensitive `data-*` / auth attributes and password/secret/token `<input>` values.
 * - Sanitizes `src`, `href`, `poster`, and `srcset` URLs (`data:`, `blob:`, `javascript:`, credentials).
 * - Truncates safely to `maxBytes` UTF-8 bytes without splitting multi-byte chars or surrogate pairs.
 */
export function sanitizeOuterHtmlSnippet(html: string, maxBytes = DEFAULT_MAX_HTML_BYTES): string {
  if (typeof html !== 'string') return '';
  let out = '';
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out += sanitizeTraceString(html.slice(i), html.length);
      break;
    }

    if (lt > i) {
      out += sanitizeTraceString(html.slice(i, lt), html.length);
    }

    const rest = html.slice(lt);
    const openMatch = rest.match(/^<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>])/);
    if (!openMatch) {
      out += '<';
      i = lt + 1;
      continue;
    }

    const tagName = openMatch[1];
    let pos = lt + 1 + tagName.length;
    let activeQuote: '"' | "'" | null = null;
    while (pos < html.length) {
      const ch = html[pos];
      if (activeQuote) {
        if (ch === activeQuote) activeQuote = null;
      } else if (ch === '"' || ch === "'") {
        activeQuote = ch;
      } else if (ch === '>') {
        break;
      }
      pos++;
    }

    if (pos >= html.length) {
      // Unclosed tag fragment — sanitize conservatively as text.
      out += sanitizeTraceString(html.slice(lt), html.length);
      break;
    }

    const inner = html.slice(lt + 1 + tagName.length, pos);
    const selfClosing = inner.endsWith('/');
    const rawAttrs = selfClosing ? inner.slice(0, -1) : inner;
    const cleanAttrs = sanitizeTagAttributes(tagName, rawAttrs);
    out += `<${tagName}${cleanAttrs}${selfClosing ? '/' : ''}>`;
    i = pos + 1;
  }

  return truncateUtf8Bytes(out, maxBytes);
}

function sanitizeTraceString(str: string, maxStringLen: number): string {
  if (str.length <= maxStringLen && !MAYBE_SENSITIVE_STRING_FAST_RE.test(str) && !KNOWN_TOKEN_PREFIX_TEST_RE.test(str)) {
    return str;
  }

  let s = str;
  if (s.includes(':')) {
    const trimmedProbe = s.trim().replace(/[\u0000-\u0020]+/g, '');
    if (DANGEROUS_URL_SCHEME_RE.test(trimmedProbe) && !/\s/.test(s.trim())) {
      return REDACTED;
    }
    s = s.replace(EMBEDDED_DANGEROUS_URI_RE, REDACTED);
  }
  if (s.includes('@')) {
    s = s.replace(EMBEDDED_CREDENTIAL_URL_RE, (m) => sanitizeUrlAttribute(m));
  }
  if (s.includes('Bearer') || s.includes('bearer')) {
    s = s.replace(BEARER_TOKEN_RE, (_m, prefix: string) => `${prefix} ${REDACTED}`);
  }
  if (s.includes('=') || s.includes(':')) {
    s = s.replace(INLINE_SECRET_KV_RE, (_m, key: string, sep: string) => `${key}${sep}${REDACTED}`);
  }
  if (KNOWN_TOKEN_PREFIX_TEST_RE.test(s)) {
    s = s.replace(KNOWN_TOKEN_PREFIX_RE, REDACTED);
  }

  return truncateText(s, maxStringLen);
}

function safeDefineProp(target: Record<string, unknown>, key: string, val: unknown): void {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    Object.defineProperty(target, key, {
      value: val,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = val;
  }
}

function isDomElement(value: unknown): value is Element {
  if (typeof Element !== 'undefined' && value instanceof Element) return true;
  if (typeof HTMLElement !== 'undefined' && value instanceof HTMLElement) return true;
  return false;
}

function sanitizeAny(
  value: unknown,
  maxStringLen: number,
  active: Set<object>,
  depth: number,
): unknown {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'boolean' || t === 'number') return value;
  if (t === 'string') return sanitizeTraceString(value as string, maxStringLen);
  if (t === 'bigint') return String(value);
  if (t === 'function') return `[Function: ${(value as { name?: string }).name || 'anonymous'}]`;
  if (t === 'symbol') return String(value);

  if (isDomElement(value)) {
    const tag = value.tagName ? value.tagName.toLowerCase() : 'element';
    const nodeId = typeof value.getAttribute === 'function' ? value.getAttribute('data-node-id') : null;
    return `<${tag} data-node-id="${nodeId || '?'}">`;
  }

  const obj = value as object;
  if (obj instanceof Date) {
    return Number.isNaN(obj.getTime()) ? 'Invalid Date' : obj.toISOString();
  }
  if (obj instanceof RegExp) {
    return obj.toString();
  }

  if (depth >= MAX_TRACE_DEPTH) return '[MaxDepth]';
  if (active.has(obj)) return '[Circular]';

  active.add(obj);
  try {
    if (obj instanceof Error) {
      const out: Record<string, unknown> = {
        name: obj.name,
        message: sanitizeTraceString(obj.message ?? '', maxStringLen),
      };
      if (typeof obj.stack === 'string') {
        out.stack = sanitizeTraceString(obj.stack, maxStringLen);
      }
      for (const k of Object.keys(obj)) {
        if (k === 'name' || k === 'message' || k === 'stack') continue;
        try {
          const v = (obj as unknown as Record<string, unknown>)[k];
          safeDefineProp(
            out,
            k,
            isSensitiveKey(k) && v !== undefined && v !== null
              ? REDACTED
              : sanitizeAny(v, maxStringLen, active, depth + 1),
          );
        } catch {
          safeDefineProp(out, k, '[unreadable]');
        }
      }
      return out;
    }

    if (Array.isArray(obj)) {
      return obj.map((item) => sanitizeAny(item, maxStringLen, active, depth + 1));
    }

    if (obj instanceof Map) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of obj.entries()) {
        const keyStr = String(k);
        safeDefineProp(
          out,
          keyStr,
          isSensitiveKey(keyStr) && v !== undefined && v !== null
            ? REDACTED
            : sanitizeAny(v, maxStringLen, active, depth + 1),
        );
      }
      return out;
    }

    if (obj instanceof Set) {
      const out: unknown[] = [];
      for (const item of obj.values()) {
        out.push(sanitizeAny(item, maxStringLen, active, depth + 1));
      }
      return out;
    }

    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj)) {
      try {
        const v = (obj as Record<string, unknown>)[k];
        safeDefineProp(
          out,
          k,
          isSensitiveKey(k) && v !== undefined && v !== null
            ? REDACTED
            : sanitizeAny(v, maxStringLen, active, depth + 1),
        );
      } catch {
        safeDefineProp(out, k, '[unreadable]');
      }
    }
    return out;
  } finally {
    active.delete(obj);
  }
}

/**
 * Sanitize an arbitrary debug-trace payload:
 * - Redacts secret/credential object keys (`token`, `secret`, `password`, `apiKey`, `auth`, `cookie`, `session`, etc.).
 * - Truncates oversized strings and redacts embedded `data:`/`blob:` URIs and credentials.
 * - Handles circular references, `Error`, `Map`, `Set`, `Array`, and `HTMLElement` safely without throwing.
 * - Preserves a zero-recursion shallow fast path for flat objects of primitives.
 */
export function sanitizeTracePayload<T>(
  value: T,
  maxStringLen = DEFAULT_MAX_TRACE_STR_LEN,
): unknown {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'boolean' || t === 'number') return value;
  if (t === 'string') return sanitizeTraceString(value as string, maxStringLen);

  // Fast path: flat object of primitives (overwhelmingly common trace payload shape).
  if (t === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    let flat = true;
    for (const k in value as Record<string, unknown>) {
      if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
      let v: unknown;
      try {
        v = (value as Record<string, unknown>)[k];
      } catch {
        flat = false;
        break;
      }
      const vt = typeof v;
      if (v === null || vt === 'undefined' || vt === 'boolean' || vt === 'number') {
        safeDefineProp(out, k, isSensitiveKey(k) && v !== null && vt !== 'undefined' ? REDACTED : v);
      } else if (vt === 'string') {
        safeDefineProp(
          out,
          k,
          isSensitiveKey(k) ? REDACTED : sanitizeTraceString(v as string, maxStringLen),
        );
      } else {
        flat = false;
        break;
      }
    }
    if (flat) return out;
  }

  return sanitizeAny(value, maxStringLen, new Set<object>(), 0);
}
