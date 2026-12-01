import { trace } from '@/shared/debug-trace';

const FONT_FETCH_TIMEOUT_MS = 1500;
const GENERIC_FAMILIES = new Set([
  'sans-serif',
  'serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  'ui-rounded',
  'emoji',
  'math',
  'fangsong',
  'inherit',
  'initial',
  'unset',
]);

const cssTextCache = new Map<string, Promise<string | null>>();
const fontDataUrlCache = new Map<string, Promise<string | null>>();

export function resetFontEmbedCache(): void {
  cssTextCache.clear();
  fontDataUrlCache.clear();
}

function normalizeFamilyName(raw: string): string {
  return raw.trim().replace(/^["']+|["']+$/g, '').toLowerCase();
}

function splitFontFamilies(rawValue: string): string[] {
  const out: string[] = [];
  for (const part of rawValue.split(',')) {
    const clean = normalizeFamilyName(part);
    if (!clean || GENERIC_FAMILIES.has(clean) || clean.startsWith('var(')) continue;
    out.push(clean);
  }
  return out;
}

/**
 * Resolve true painted font families on `root` and its descendants using
 * `getComputedStyle` so CSS custom properties like `var(--typo-heading1-font)`
 * resolve to concrete family names (e.g. "compacta mobsters").
 */
export function collectUsedFontFamilies(root: HTMLElement): Set<string> {
  const used = new Set<string>();
  const elements: Element[] = [root];
  if (typeof root.querySelectorAll === 'function') {
    for (const child of Array.from(root.querySelectorAll('*'))) {
      elements.push(child);
    }
  }
  for (const el of elements) {
    let computedFamily = '';
    try {
      if (typeof getComputedStyle === 'function') {
        computedFamily = getComputedStyle(el).fontFamily || '';
      }
    } catch {
      // Ignore detached / non-computed nodes
    }
    const raw = computedFamily || (el as HTMLElement).style?.fontFamily || '';
    if (!raw) continue;
    for (const fam of splitFontFamilies(raw)) {
      used.add(fam);
    }
  }
  return used;
}

function extractAtRuleBlocks(css: string, rulePrefix: string): string[] {
  const blocks: string[] = [];
  const lower = css.toLowerCase();
  let i = 0;
  while (i < css.length) {
    const start = lower.indexOf(rulePrefix, i);
    if (start === -1) break;
    let j = start + rulePrefix.length;
    while (j < css.length && css[j] !== '{') j++;
    if (j >= css.length) break;
    let depth = 1;
    j++;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    blocks.push(css.slice(start, j));
    i = j;
  }
  return blocks;
}

function extractImportUrls(css: string): string[] {
  const urls: string[] = [];
  const re = /@import\s+(?:url\(\s*(['"]?)([^'")]+)\1\s*\)|(['"])([^'"]+)\3)[^;]*;/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css)) !== null) {
    const url = (m[2] || m[4] || '').trim();
    if (url) urls.push(url);
  }
  return urls;
}

function extractFontFaceFamily(block: string): string | null {
  const m = /font-family\s*:\s*([^;}{]+)/i.exec(block);
  if (!m) return null;
  const normalized = normalizeFamilyName(m[1]);
  return normalized || null;
}

function resolveResourceUrl(rawUrl: string, baseUrl: string | null): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return trimmed;
  try {
    if (baseUrl && baseUrl !== 'about:blank') {
      return new URL(trimmed, baseUrl).href;
    }
    if (typeof window !== 'undefined' && window.location?.href && window.location.href !== 'about:blank') {
      return new URL(trimmed, window.location.href).href;
    }
  } catch {
    // Fall back to original URL when no valid base URL exists
  }
  return trimmed;
}

function mimeTypeFromFontUrl(url: string, contentTypeHeader?: string | null): string {
  const cleanUrl = url.split(/[?#]/)[0].toLowerCase();
  if (cleanUrl.endsWith('.woff2')) return 'font/woff2';
  if (cleanUrl.endsWith('.woff')) return 'font/woff';
  if (cleanUrl.endsWith('.ttf')) return 'font/ttf';
  if (cleanUrl.endsWith('.otf')) return 'font/otf';
  if (cleanUrl.endsWith('.eot')) return 'application/vnd.ms-fontobject';
  if (cleanUrl.endsWith('.svg')) return 'image/svg+xml';
  if (contentTypeHeader) {
    const base = contentTypeHeader.split(';')[0].trim();
    if (base) return base;
  }
  return 'application/octet-stream';
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function fetchTextCached(url: string): Promise<string | null> {
  if (typeof fetch !== 'function') return null;
  const cached = cssTextCache.get(url);
  if (cached) return cached;

  const task = (async () => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), FONT_FETCH_TIMEOUT_MS) : null;
    try {
      const res = await fetch(url, controller ? { signal: controller.signal } : undefined);
      if (!res.ok) return null;
      return await res.text();
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  })().then((result) => {
    if (result === null) cssTextCache.delete(url);
    return result;
  });

  cssTextCache.set(url, task);
  return task;
}

async function fetchFontAsDataUrl(url: string): Promise<string | null> {
  if (typeof fetch !== 'function') return null;
  const cached = fontDataUrlCache.get(url);
  if (cached) return cached;

  const task = (async () => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), FONT_FETCH_TIMEOUT_MS) : null;
    try {
      const res = await fetch(url, controller ? { signal: controller.signal } : undefined);
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      const mime = mimeTypeFromFontUrl(url, res.headers?.get?.('content-type'));
      return `data:${mime};base64,${arrayBufferToBase64(buf)}`;
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  })().then((result) => {
    if (result === null) fontDataUrlCache.delete(url);
    return result;
  });

  fontDataUrlCache.set(url, task);
  return task;
}

async function inlineFontUrlsInRule(ruleCss: string, baseUrl: string | null): Promise<string> {
  const urlRe = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;
  const matches = Array.from(ruleCss.matchAll(urlRe));
  if (matches.length === 0) return ruleCss;

  const replacements = await Promise.all(
    matches.map(async (m) => {
      const rawUrl = m[2].trim();
      if (!rawUrl || rawUrl.startsWith('data:') || rawUrl.startsWith('blob:')) return null;
      const resolved = resolveResourceUrl(rawUrl, baseUrl);
      const dataUrl = await fetchFontAsDataUrl(resolved);
      return dataUrl ? { original: m[0], replacement: `url("${dataUrl}")` } : null;
    }),
  );

  let out = ruleCss;
  for (const item of replacements) {
    if (item) {
      out = out.replace(item.original, item.replacement);
    }
  }
  return out;
}

interface FontFaceSourceEntry {
  cssText: string;
  baseUrl: string | null;
}

/**
 * Build self-contained `@font-face` CSS with base64 data URLs for every web
 * or uploaded custom font rendered inside `el`. Cached per stylesheet/font URL
 * so repeated captures incur near-zero overhead.
 */
export async function collectSandboxFontEmbedCSS(el: HTMLElement): Promise<string> {
  const doc = el.ownerDocument;
  if (!doc) return '';

  const usedFamilies = collectUsedFontFamilies(el);
  if (usedFamilies.size === 0) return '';

  const docBaseUrl =
    typeof window !== 'undefined' && window.location?.href && window.location.href !== 'about:blank'
      ? window.location.href
      : null;

  const candidateRules: FontFaceSourceEntry[] = [];
  const externalSheetUrls = new Set<string>();

  // 1. Collect dedicated sandbox font sheets (`[data-canvas-fonts]`) and inline styles
  const styleNodes = Array.from(doc.querySelectorAll('style'));
  for (const styleEl of styleNodes) {
    const cssText = styleEl.textContent || '';
    if (!cssText) continue;
    const isDedicatedFonts = styleEl.hasAttribute('data-canvas-fonts');
    if (isDedicatedFonts || cssText.includes('@font-face') || cssText.includes('@import')) {
      for (const impUrl of extractImportUrls(cssText)) {
        externalSheetUrls.add(resolveResourceUrl(impUrl, docBaseUrl));
      }
      for (const block of extractAtRuleBlocks(cssText, '@font-face')) {
        candidateRules.push({ cssText: block, baseUrl: docBaseUrl });
      }
    }
  }

  // 2. Collect dynamically injected Google Fonts / stylesheet links in <head>
  for (const linkEl of Array.from(doc.querySelectorAll('link[rel="stylesheet"]'))) {
    const href = linkEl.getAttribute('href');
    if (href) {
      externalSheetUrls.add(resolveResourceUrl(href, docBaseUrl));
    }
  }

  // 3. Collect accessible CSSOM @font-face rules not already captured from text
  if (doc.styleSheets) {
    for (const sheet of Array.from(doc.styleSheets)) {
      try {
        const rules = sheet.cssRules;
        if (!rules) continue;
        for (const rule of Array.from(rules)) {
          if (typeof CSSRule !== 'undefined' && rule.type === CSSRule.FONT_FACE_RULE) {
            candidateRules.push({ cssText: rule.cssText, baseUrl: sheet.href ?? docBaseUrl });
          } else if (typeof CSSRule !== 'undefined' && rule.type === CSSRule.IMPORT_RULE) {
            const importHref = (rule as CSSImportRule).href;
            if (importHref) {
              externalSheetUrls.add(resolveResourceUrl(importHref, sheet.href ?? docBaseUrl));
            }
          }
        }
      } catch {
        // Cross-origin CSSOM access may throw SecurityError; link tag fallback handles it
      }
    }
  }

  // 4. Fetch external font stylesheets (cached) and collect their @font-face rules
  if (externalSheetUrls.size > 0) {
    await Promise.all(
      Array.from(externalSheetUrls).map(async (sheetUrl) => {
        const cssText = await fetchTextCached(sheetUrl);
        if (!cssText) return;
        for (const block of extractAtRuleBlocks(cssText, '@font-face')) {
          candidateRules.push({ cssText: block, baseUrl: sheetUrl });
        }
      }),
    );
  }

  // 5. Filter to used font families & deduplicate exact blocks
  const seenBlocks = new Set<string>();
  const matchedRules: FontFaceSourceEntry[] = [];
  for (const entry of candidateRules) {
    const fam = extractFontFaceFamily(entry.cssText);
    if (!fam || !usedFamilies.has(fam)) continue;
    const dedupKey = `${fam}::${entry.cssText.replace(/\s+/g, ' ').trim()}`;
    if (seenBlocks.has(dedupKey)) continue;
    seenBlocks.add(dedupKey);
    matchedRules.push(entry);
  }

  if (matchedRules.length === 0) return '';

  const embedded = await Promise.all(
    matchedRules.map((entry) => inlineFontUrlsInRule(entry.cssText, entry.baseUrl)),
  );
  const result = embedded.filter(Boolean).join('\n');
  trace.action('canvas-sandbox:font-embed-css', {
    usedCount: usedFamilies.size,
    matchedRules: matchedRules.length,
    cssBytes: result.length,
  });
  return result;
}
