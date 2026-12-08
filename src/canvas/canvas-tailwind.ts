// canvas-tailwind.ts — Optional Tailwind CSS detection & @scope wrapping for the canvas.
//
// When a project uses Tailwind v4 (`@import "tailwindcss";`) or v3 (`@tailwind ...;`),
// any pre-compiled utility stylesheet must be stripped of global `*` / `html` / `body`
// preflight resets and wrapped in `@scope ([data-content-root]) { ... }` so utilities
// never leak into or reset the Revyme editor chrome.

const TAILWIND_DIRECTIVE_RE = /@import\s+["']tailwindcss(?:\/[^"']*)?["']|@tailwind\s+(?:base|components|utilities)\b/;

/**
 * Return `true` when `globalsCSS` declares a Tailwind CSS v4 `@import "tailwindcss"`
 * or v3 `@tailwind base|components|utilities` directive.
 */
export function hasTailwindImport(globalsCSS: string): boolean {
  if (!globalsCSS) return false;
  return TAILWIND_DIRECTIVE_RE.test(globalsCSS);
}

function skipWsAndComments(css: string, pos: number, limit: number): number {
  let i = pos;
  while (i < limit) {
    const ch = css[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      i++;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const close = css.indexOf('*/', i + 2);
      i = close === -1 ? limit : Math.min(limit, close + 2);
      continue;
    }
    break;
  }
  return i;
}

function stripComments(text: string): string {
  let out = '';
  let inQuote: string | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (inQuote) {
      out += ch;
      if (ch === '\\') escaped = true;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close === -1) break;
      i = close + 1;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out.trim();
}

function findMatchingBrace(css: string, openBraceIdx: number, limit: number): number {
  let depth = 1;
  let inQuote: string | null = null;
  let escaped = false;
  for (let i = openBraceIdx + 1; i < limit; i++) {
    const ch = css[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inQuote) {
      if (ch === '\\') escaped = true;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const close = css.indexOf('*/', i + 2);
      if (close === -1) return -1;
      i = close + 1;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitSelectorList(selector: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let inQuote: string | null = null;
  let escaped = false;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (inQuote) {
      cur += ch;
      if (ch === '\\') escaped = true;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function isGlobalPreflightReset(selector: string): boolean {
  const s = selector.trim();
  if (!s) return true;
  if (/^\*(?:::[a-zA-Z-]+)*$/.test(s)) return true;
  if (/^::[a-zA-Z-]+$/.test(s)) return true;
  if (/^(?:html|body)(?:$|[.:#\[]|::?[a-zA-Z-]+)/i.test(s)) return true;
  if (/^:(?:root|host)(?:$|[.:#\[]|::?[a-zA-Z-]+)/i.test(s)) return true;
  return false;
}

function collectScopedTailwindRules(css: string, start: number, limit: number): string[] {
  const rules: string[] = [];
  let pos = start;

  while (pos < limit) {
    pos = skipWsAndComments(css, pos, limit);
    if (pos >= limit) break;

    let headerEnd = -1;
    let isBlock = false;
    let inQuote: string | null = null;
    let escaped = false;
    let parenDepth = 0;

    for (let i = pos; i < limit; i++) {
      const ch = css[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (inQuote) {
        if (ch === '\\') escaped = true;
        else if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        inQuote = ch;
        continue;
      }
      if (ch === '/' && css[i + 1] === '*') {
        const close = css.indexOf('*/', i + 2);
        if (close === -1) {
          i = limit;
          break;
        }
        i = close + 1;
        continue;
      }
      if (ch === '(') parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === '{') {
        headerEnd = i;
        isBlock = true;
        break;
      } else if (ch === ';' && parenDepth === 0) {
        headerEnd = i;
        isBlock = false;
        break;
      }
    }

    if (headerEnd === -1) break;
    if (!isBlock) {
      pos = headerEnd + 1;
      continue;
    }

    const closeBrace = findMatchingBrace(css, headerEnd, limit);
    if (closeBrace === -1) break;

    const rawHeader = stripComments(css.slice(pos, headerEnd));
    if (rawHeader.startsWith('@')) {
      const lower = rawHeader.toLowerCase();
      if (/^@(?:layer|scope)\b/.test(lower)) {
        rules.push(...collectScopedTailwindRules(css, headerEnd + 1, closeBrace));
      } else if (/^@(?:media|supports|container)\b/.test(lower)) {
        const inner = collectScopedTailwindRules(css, headerEnd + 1, closeBrace);
        if (inner.length > 0) {
          rules.push(`${rawHeader} {\n${inner.join('\n')}\n}`);
        }
      } else if (/^@(?:-\w+-)?keyframes\b/.test(lower)) {
        rules.push(`${rawHeader} {${css.slice(headerEnd + 1, closeBrace)}}`);
      }
      pos = closeBrace + 1;
      continue;
    }

    const parts = splitSelectorList(rawHeader);
    const kept = parts.filter((p) => !isGlobalPreflightReset(p));
    if (kept.length > 0) {
      const body = css.slice(headerEnd + 1, closeBrace);
      const selectorOut = kept.length === parts.length ? rawHeader : kept.join(', ');
      rules.push(`${selectorOut} {${body}}`);
    }

    pos = closeBrace + 1;
  }

  return rules;
}

/**
 * Strip global `*`, `html`, `body`, `:root`, and `:host` preflight resets from
 * compiled Tailwind CSS, unwrap `@layer` blocks, and wrap the remaining utility
 * rules inside `@scope ([data-content-root]) { ... }`.
 */
export function scopeTailwindCSS(compiledCSS: string): string {
  if (!compiledCSS || !compiledCSS.trim()) return '';
  const rules = collectScopedTailwindRules(compiledCSS, 0, compiledCSS.length);
  if (rules.length === 0) return '';
  return `@scope ([data-content-root]) {\n${rules.join('\n')}\n}`;
}
