// packages/automation-core/src/operations/artifacts.ts
import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { Operation, FileChange, Snapshot, OperationContext } from '../contracts';
import { defaultRegistry } from '../registry';
import { toCamelCase } from '../ingestion/styles';
import { fragmentsInsertOperation } from './fragments';

export const ARTIFACTS_FILE_PATH = '_meta/artifacts.json';

export interface SketchArtifact {
  id: string;
  title: string;
  html: string;
  x: number;
  y: number;
  width: number;
  height: number;
  updatedAt: number;
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function isValidArtifact(value: unknown): value is SketchArtifact {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    typeof item.title === 'string' &&
    typeof item.html === 'string' &&
    typeof item.x === 'number' &&
    typeof item.y === 'number' &&
    typeof item.width === 'number' &&
    typeof item.height === 'number' &&
    typeof item.updatedAt === 'number' &&
    Number.isFinite(item.x) &&
    Number.isFinite(item.y) &&
    Number.isFinite(item.width) &&
    Number.isFinite(item.height) &&
    Number.isFinite(item.updatedAt)
  );
}

export function parseArtifacts(json: string | null | undefined): SketchArtifact[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidArtifact);
  } catch {
    return [];
  }
}

export function serializeArtifacts(artifacts: SketchArtifact[]): string {
  return JSON.stringify(artifacts, null, 2);
}

function readArtifactsState(snapshot: Snapshot): {
  beforeRaw: string | null;
  beforeHash: string | null;
  artifacts: SketchArtifact[];
} {
  const beforeRaw = snapshot.files.get(ARTIFACTS_FILE_PATH) ?? null;
  const beforeHash = beforeRaw !== null ? sha256(beforeRaw) : null;
  return {
    beforeRaw,
    beforeHash,
    artifacts: parseArtifacts(beforeRaw),
  };
}

// ─── HTML → JSX Normalization ────────────────────────────────────────────────

const HTML_VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const HTML_TO_JSX_ATTR_MAP: Record<string, string> = {
  class: 'className',
  for: 'htmlFor',
  tabindex: 'tabIndex',
  readonly: 'readOnly',
  maxlength: 'maxLength',
  colspan: 'colSpan',
  rowspan: 'rowSpan',
  crossorigin: 'crossOrigin',
  autocomplete: 'autoComplete',
  autofocus: 'autoFocus',
  contenteditable: 'contentEditable',
  srcdoc: 'srcDoc',
  novalidate: 'noValidate',
  charset: 'charSet',
  enctype: 'encType',
  datetime: 'dateTime',
  'xlink:href': 'xlinkHref',
  'xml:space': 'xmlSpace',
  'xml:lang': 'xmlLang',
  'stroke-width': 'strokeWidth',
  'stroke-linecap': 'strokeLinecap',
  'stroke-linejoin': 'strokeLinejoin',
  'stroke-dasharray': 'strokeDasharray',
  'stroke-dashoffset': 'strokeDashoffset',
  'stroke-miterlimit': 'strokeMiterlimit',
  'stroke-opacity': 'strokeOpacity',
  'fill-rule': 'fillRule',
  'fill-opacity': 'fillOpacity',
  'clip-rule': 'clipRule',
  'clip-path': 'clipPath',
  viewbox: 'viewBox',
  'stop-color': 'stopColor',
  'stop-opacity': 'stopOpacity',
  preserveaspectratio: 'preserveAspectRatio',
};

const DANGEROUS_URI_ATTRS = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'xlink:href',
  'xlinkhref',
]);

function safeFromCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return '';
  }
  return String.fromCodePoint(code);
}

function decodeHtmlEntitiesForUriCheck(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);?/g, (_, hex) => safeFromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec) => safeFromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&amp;/gi, '&');
}

function isDangerousUri(rawValue: string): boolean {
  const decoded = decodeHtmlEntitiesForUriCheck(rawValue);
  // Strip ASCII control chars & whitespace so obfuscated schemes like "java\tscript:" are caught
  const compact = decoded.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  return (
    compact.startsWith('javascript:') ||
    compact.startsWith('vbscript:') ||
    /^data:text\/html(?:[;,]|$)/.test(compact)
  );
}

function extractStaticJsxStringExpr(exprWrapper: string): string | null {
  if (!exprWrapper.startsWith('{') || !exprWrapper.endsWith('}')) return null;
  const inner = exprWrapper.slice(1, -1).trim();
  if (
    (inner.startsWith('"') && inner.endsWith('"')) ||
    (inner.startsWith("'") && inner.endsWith("'")) ||
    (inner.startsWith('`') && inner.endsWith('`') && !inner.includes('${'))
  ) {
    return inner.slice(1, -1);
  }
  return null;
}

function splitCssDeclarations(cssText: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: string | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < cssText.length; i++) {
    const ch = cssText[i];
    if (quote) {
      current += ch;
      if (ch === quote && cssText[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === '(') {
      parenDepth++;
      current += ch;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
    } else if (ch === '[') {
      bracketDepth++;
      current += ch;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
    } else if (ch === ';' && parenDepth === 0 && bracketDepth === 0) {
      if (current.trim()) out.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function formatStylePropertyKey(rawProp: string): string {
  const prop = rawProp.trim();
  if (prop.startsWith('--')) return JSON.stringify(prop);
  const lower = prop.toLowerCase();
  let key: string;
  if (lower.startsWith('-ms-')) {
    key = `ms${toCamelCase(lower.slice(3))}`;
  } else {
    key = toCamelCase(prop);
  }
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

function cssStringToJsxStyleObject(rawStyle: string): string | null {
  const decoded = rawStyle
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&');

  const pairs: string[] = [];
  for (const decl of splitCssDeclarations(decoded)) {
    const colonIdx = decl.indexOf(':');
    if (colonIdx === -1) continue;
    const rawProp = decl.slice(0, colonIdx).trim();
    const rawVal = decl
      .slice(colonIdx + 1)
      .replace(/\s*!important\s*$/i, '')
      .trim();
    if (!rawProp || !rawVal) continue;
    pairs.push(`${formatStylePropertyKey(rawProp)}: ${JSON.stringify(rawVal)}`);
  }

  if (pairs.length === 0) return null;
  return `{{ ${pairs.join(', ')} }}`;
}

function unquoteAttrString(literal: string): string {
  if (
    (literal.startsWith('"') && literal.endsWith('"')) ||
    (literal.startsWith("'") && literal.endsWith("'"))
  ) {
    return literal.slice(1, -1);
  }
  return literal;
}

function transformTagAttributes(rawAttrs: string): string {
  const out: string[] = [];
  let i = 0;

  while (i < rawAttrs.length) {
    while (i < rawAttrs.length && /\s/.test(rawAttrs[i])) i++;
    if (i >= rawAttrs.length) break;

    if (rawAttrs[i] === '{') {
      const start = i;
      let depth = 0;
      let quote: string | null = null;
      while (i < rawAttrs.length) {
        const ch = rawAttrs[i];
        if (quote) {
          if (ch === quote && rawAttrs[i - 1] !== '\\') quote = null;
        } else if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        i++;
      }
      out.push(rawAttrs.slice(start, i));
      continue;
    }

    const nameStart = i;
    while (i < rawAttrs.length && !/[\s=/>]/.test(rawAttrs[i])) i++;
    const rawName = rawAttrs.slice(nameStart, i);
    if (!rawName) {
      i++;
      continue;
    }

    while (i < rawAttrs.length && /\s/.test(rawAttrs[i])) i++;

    let rawValue: string | null = null;
    if (rawAttrs[i] === '=') {
      i++;
      while (i < rawAttrs.length && /\s/.test(rawAttrs[i])) i++;
      if (rawAttrs[i] === '"' || rawAttrs[i] === "'") {
        const q = rawAttrs[i];
        const valStart = i;
        i++;
        while (i < rawAttrs.length) {
          if (rawAttrs[i] === q && rawAttrs[i - 1] !== '\\') {
            i++;
            break;
          }
          i++;
        }
        rawValue = rawAttrs.slice(valStart, i);
      } else if (rawAttrs[i] === '{') {
        const valStart = i;
        let depth = 0;
        let quote: string | null = null;
        while (i < rawAttrs.length) {
          const ch = rawAttrs[i];
          if (quote) {
            if (ch === quote && rawAttrs[i - 1] !== '\\') quote = null;
          } else if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
          } else if (ch === '{') {
            depth++;
          } else if (ch === '}') {
            depth--;
            if (depth === 0) {
              i++;
              break;
            }
          }
          i++;
        }
        rawValue = rawAttrs.slice(valStart, i);
      } else {
        const valStart = i;
        while (i < rawAttrs.length && !/[\s>]/.test(rawAttrs[i])) i++;
        const bare = rawAttrs.slice(valStart, i);
        rawValue = bare ? JSON.stringify(bare) : '""';
      }
    }

    const lowerName = rawName.toLowerCase();
    // Strip ALL inline HTML/JSX event handlers (case-insensitive, whether quoted, bare, or JSX-brace wrapped)
    if (/^on[a-z]+$/.test(lowerName)) {
      continue;
    }

    // Strip XML namespace attributes (e.g. xmlns:xlink) which Babel JSX rejects by default
    if (lowerName === 'xmlns:xlink' || lowerName.startsWith('xmlns:')) {
      continue;
    }

    const mappedName = HTML_TO_JSX_ATTR_MAP[lowerName] ?? rawName;

    if (
      (DANGEROUS_URI_ATTRS.has(lowerName) || DANGEROUS_URI_ATTRS.has(mappedName.toLowerCase())) &&
      rawValue !== null
    ) {
      const candidateUri = rawValue.startsWith('{')
        ? extractStaticJsxStringExpr(rawValue)
        : unquoteAttrString(rawValue);
      if (candidateUri !== null && isDangerousUri(candidateUri)) {
        if (mappedName === 'href') {
          out.push('href="#"');
        }
        continue;
      }
    }

    if (mappedName === 'style' && rawValue !== null && !rawValue.startsWith('{')) {
      const styleObj = cssStringToJsxStyleObject(unquoteAttrString(rawValue));
      if (styleObj) {
        out.push(`style=${styleObj}`);
      }
      continue;
    }

    if (rawValue === null) {
      out.push(mappedName);
    } else if (rawValue.startsWith("'") && rawValue.endsWith("'")) {
      out.push(`${mappedName}=${JSON.stringify(unquoteAttrString(rawValue))}`);
    } else {
      out.push(`${mappedName}=${rawValue}`);
    }
  }

  return out.length > 0 ? ` ${out.join(' ')}` : '';
}

function scanOpeningTagEnd(str: string, startAfterTagName: number): number {
  let i = startAfterTagName;
  let quote: string | null = null;
  let braceDepth = 0;

  while (i < str.length) {
    const ch = str[i];
    if (quote) {
      if (ch === quote && str[i - 1] !== '\\') quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || (braceDepth > 0 && ch === '`')) {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      i++;
      continue;
    }
    if (ch === '}' && braceDepth > 0) {
      braceDepth--;
      i++;
      continue;
    }
    if (ch === '>' && braceDepth === 0) {
      return i;
    }
    i++;
  }
  return -1;
}

function matchCloseTagLength(html: string, idx: number, tagName: string): number | null {
  if (html[idx] !== '<' || html[idx + 1] !== '/') return null;
  const afterSlash = idx + 2;
  if (html.slice(afterSlash, afterSlash + tagName.length).toLowerCase() !== tagName) {
    return null;
  }
  let j = afterSlash + tagName.length;
  while (j < html.length && /\s/.test(html[j])) j++;
  return html[j] === '>' ? j + 1 - idx : null;
}

function stripRawElementBlocks(html: string, tagName: 'script' | 'style'): string {
  const openRe = new RegExp(`<${tagName}(?=[\\s/>])`, 'gi');
  let out = '';
  let cursor = 0;

  while (cursor < html.length) {
    openRe.lastIndex = cursor;
    const match = openRe.exec(html);
    if (!match) {
      out += html.slice(cursor);
      break;
    }

    const start = match.index;
    out += html.slice(cursor, start);

    const openEnd = scanOpeningTagEnd(html, start + 1 + tagName.length);
    if (openEnd === -1) {
      break;
    }

    const openTagText = html.slice(start, openEnd + 1);
    if (openTagText.trimEnd().endsWith('/>')) {
      cursor = openEnd + 1;
      continue;
    }

    // Quote- and comment-aware scan so "</script>" or "</style>" inside JS/CSS
    // string literals does not prematurely terminate stripping; falls back to
    // the first closing tag if a string literal is unclosed at EOF. Closing tags
    // inside // line comments or unclosed /* block comments terminate the block
    // immediately per HTML rawtext boundaries.
    let i = openEnd + 1;
    let quote: string | null = null;
    let inLineComment = false;
    let inBlockComment = false;
    let firstCloseFallback: number | null = null;
    let closeEnd: number | null = null;

    while (i < html.length) {
      const ch = html[i];
      if (inLineComment) {
        const closeLen = matchCloseTagLength(html, i, tagName);
        if (closeLen !== null) {
          closeEnd = i + closeLen;
          break;
        }
        if (ch === '\n' || ch === '\r') inLineComment = false;
        i++;
        continue;
      }
      if (inBlockComment) {
        const closeLen = matchCloseTagLength(html, i, tagName);
        if (closeLen !== null) {
          closeEnd = i + closeLen;
          break;
        }
        if (ch === '*' && html[i + 1] === '/') {
          inBlockComment = false;
          i += 2;
          continue;
        }
        i++;
        continue;
      }
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
          i++;
          continue;
        }
        const closeLen = matchCloseTagLength(html, i, tagName);
        if (closeLen !== null && firstCloseFallback === null) {
          firstCloseFallback = i + closeLen;
        }
        i++;
        continue;
      }

      if (ch === "'" || ch === '"' || (tagName === 'script' && ch === '`')) {
        quote = ch;
        i++;
        continue;
      }
      if (ch === '/' && html[i + 1] === '*') {
        inBlockComment = true;
        i += 2;
        continue;
      }
      if (tagName === 'script' && ch === '/' && html[i + 1] === '/') {
        inLineComment = true;
        i += 2;
        continue;
      }
      const closeLen = matchCloseTagLength(html, i, tagName);
      if (closeLen !== null) {
        closeEnd = i + closeLen;
        break;
      }
      i++;
    }

    if (closeEnd !== null) {
      cursor = closeEnd;
    } else if (firstCloseFallback !== null) {
      cursor = firstCloseFallback;
    } else {
      cursor = html.length;
    }
  }

  return out;
}

function matchEscapedStringExpr(str: string, startIdx: number): number | null {
  if (str[startIdx] !== '{') return null;
  let j = startIdx + 1;
  while (j < str.length && (str[j] === ' ' || str[j] === '\t')) j++;
  const quote = str[j];
  if (quote !== "'" && quote !== '"') return null;
  j++;
  while (j < str.length) {
    const c = str[j];
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === '\n' || c === '\r') return null;
    if (c === quote) {
      j++;
      break;
    }
    j++;
  }
  if (j > str.length || str[j - 1] !== quote) return null;
  while (j < str.length && (str[j] === ' ' || str[j] === '\t')) j++;
  if (str[j] === '}') return j + 1;
  return null;
}

/**
 * Normalize an HTML/JSX snippet (possibly a full HTML document with wrappers,
 * scripts, inline CSS style strings, class=/for=, SVG attrs, and unclosed void tags)
 * into clean JSX ready for `ingestJSXNodes` / `fragments.insert`.
 */
export function normalizeHtmlToJsx(rawHtml: string): string {
  let cleaned = stripRawElementBlocks(rawHtml, 'script');
  cleaned = stripRawElementBlocks(cleaned, 'style');
  cleaned = cleaned
    .replace(/<!DOCTYPE\b[^>]*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<head\b[^>]*\/>/gi, '')
    .replace(/<head\b[^>]*>[\s\S]*?(?:<\/head\s*>|$)/gi, '')
    .replace(/<\/?html\b[^>]*>/gi, '')
    .replace(/<\/?body\b[^>]*>/gi, '')
    .replace(/<\/(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)\s*>/gi, '');

  let result = '';
  let i = 0;

  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (ch === '{') {
      const escapedEnd = matchEscapedStringExpr(cleaned, i);
      if (escapedEnd !== null) {
        result += cleaned.slice(i, escapedEnd);
        i = escapedEnd;
      } else {
        result += "{'{'}";
        i++;
      }
      continue;
    }

    if (ch === '}') {
      result += "{'}'}";
      i++;
      continue;
    }

    if (ch !== '<') {
      result += ch;
      i++;
      continue;
    }

    const next = cleaned[i + 1] ?? '';
    if (next === '/') {
      const closeEnd = cleaned.indexOf('>', i + 2);
      if (closeEnd === -1) {
        result += cleaned.slice(i);
        break;
      }
      result += cleaned.slice(i, closeEnd + 1);
      i = closeEnd + 1;
      continue;
    }

    if (next === '>') {
      result += '<>';
      i += 2;
      continue;
    }

    if (/[a-zA-Z]/.test(next)) {
      let nameEnd = i + 1;
      while (nameEnd < cleaned.length && /[a-zA-Z0-9_.:-]/.test(cleaned[nameEnd])) {
        nameEnd++;
      }
      const tagName = cleaned.slice(i + 1, nameEnd);
      const tagEnd = scanOpeningTagEnd(cleaned, nameEnd);
      if (tagEnd === -1) {
        result += cleaned.slice(i);
        break;
      }

      let rawBody = cleaned.slice(nameEnd, tagEnd);
      const trimmedEnd = rawBody.trimEnd();
      const alreadySelfClosed = trimmedEnd.endsWith('/');
      if (alreadySelfClosed) {
        rawBody = trimmedEnd.slice(0, -1);
      }

      const attrsStr = transformTagAttributes(rawBody);
      const shouldSelfClose = alreadySelfClosed || HTML_VOID_TAGS.has(tagName.toLowerCase());
      result += shouldSelfClose ? `<${tagName}${attrsStr} />` : `<${tagName}${attrsStr}>`;
      i = tagEnd + 1;
      continue;
    }

    result += '&lt;';
    i++;
  }

  return result.trim();
}

// ─── 1. artifacts.create ─────────────────────────────────────────────────────

export const artifactsCreateInputSchema = z.object({
  id: z.string().min(1).optional().describe('Optional explicit artifact ID'),
  title: z.string().min(1, 'Artifact title must not be empty'),
  html: z.string().min(1, 'Artifact HTML must not be empty'),
  x: z.number().finite().default(0),
  y: z.number().finite().default(0),
  width: z.number().finite().positive().default(400),
  height: z.number().finite().positive().default(300),
  updatedAt: z.number().int().nonnegative().optional(),
});
export type ArtifactsCreateInput = z.input<typeof artifactsCreateInputSchema>;

export const artifactsCreateOperation: Operation<
  ArtifactsCreateInput,
  { artifact: SketchArtifact; changes: FileChange[] }
> = {
  name: 'artifacts.create',
  description: 'Create a null-origin HTML/CSS/JS sketch artifact on the canvas in _meta/artifacts.json',
  category: 'artifacts',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T10',
  inputSchema: artifactsCreateInputSchema,
  async execute(snapshot, input, context: OperationContext) {
    const { beforeHash, artifacts } = readArtifactsState(snapshot);
    const id = input.id?.trim() || context.createId('artifact');

    if (artifacts.some((a) => a.id === id)) {
      throw new Error(`ARTIFACT_ALREADY_EXISTS: SketchArtifact "${id}" already exists.`);
    }

    const artifact: SketchArtifact = {
      id,
      title: input.title,
      html: input.html,
      x: input.x ?? 0,
      y: input.y ?? 0,
      width: input.width ?? 400,
      height: input.height ?? 300,
      updatedAt: input.updatedAt ?? Date.now(),
    };

    const nextContent = serializeArtifacts([...artifacts, artifact]);
    context.trace('artifacts:create', { id: artifact.id, title: artifact.title });

    return {
      artifact,
      changes: [
        {
          path: ARTIFACTS_FILE_PATH,
          beforeHash,
          content: nextContent,
        },
      ],
    };
  },
};

// ─── 2. artifacts.update ─────────────────────────────────────────────────────

export const artifactsUpdateInputSchema = z.object({
  id: z.string().min(1, 'Artifact ID must not be empty'),
  expectedUpdatedAt: z.number().finite().optional().describe('Optimistic CAS guard on artifact.updatedAt'),
  title: z.string().min(1).optional(),
  html: z.string().optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  width: z.number().finite().positive().optional(),
  height: z.number().finite().positive().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
});
export type ArtifactsUpdateInput = z.input<typeof artifactsUpdateInputSchema>;

export const artifactsUpdateOperation: Operation<
  ArtifactsUpdateInput,
  { artifact: SketchArtifact; changes: FileChange[] }
> = {
  name: 'artifacts.update',
  description: 'Update an existing sketch artifact in _meta/artifacts.json with optional expectedUpdatedAt CAS',
  category: 'artifacts',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T10',
  inputSchema: artifactsUpdateInputSchema,
  async execute(snapshot, input, context: OperationContext) {
    const { beforeHash, artifacts } = readArtifactsState(snapshot);
    const idx = artifacts.findIndex((a) => a.id === input.id);
    if (idx === -1) {
      throw new Error(`ARTIFACT_NOT_FOUND: SketchArtifact "${input.id}" not found.`);
    }

    const current = artifacts[idx];
    if (input.expectedUpdatedAt !== undefined && current.updatedAt !== input.expectedUpdatedAt) {
      throw new Error(
        `ARTIFACT_CAS_CONFLICT: Expected updatedAt ${input.expectedUpdatedAt} for "${input.id}", got ${current.updatedAt}.`,
      );
    }

    const nextUpdatedAt = input.updatedAt ?? Math.max(Date.now(), current.updatedAt + 1);
    const updated: SketchArtifact = {
      ...current,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.html !== undefined ? { html: input.html } : {}),
      ...(input.x !== undefined ? { x: input.x } : {}),
      ...(input.y !== undefined ? { y: input.y } : {}),
      ...(input.width !== undefined ? { width: input.width } : {}),
      ...(input.height !== undefined ? { height: input.height } : {}),
      updatedAt: nextUpdatedAt,
    };

    const nextArtifacts = artifacts.map((item, i) => (i === idx ? updated : item));
    const nextContent = serializeArtifacts(nextArtifacts);
    context.trace('artifacts:update', { id: updated.id, updatedAt: updated.updatedAt });

    return {
      artifact: updated,
      changes: [
        {
          path: ARTIFACTS_FILE_PATH,
          beforeHash,
          content: nextContent,
        },
      ],
    };
  },
};

// ─── 3. artifacts.fork ───────────────────────────────────────────────────────

export const artifactsForkInputSchema = z.object({
  id: z.string().min(1, 'Source artifact ID must not be empty'),
  offset: z
    .object({
      x: z.number().finite(),
      y: z.number().finite(),
    })
    .default({ x: 40, y: 40 }),
  title: z.string().min(1).optional(),
  newId: z.string().min(1).optional(),
});
export type ArtifactsForkInput = z.input<typeof artifactsForkInputSchema>;

export const artifactsForkOperation: Operation<
  ArtifactsForkInput,
  { artifact: SketchArtifact; changes: FileChange[] }
> = {
  name: 'artifacts.fork',
  description: 'Clone an existing sketch artifact at a canvas offset in _meta/artifacts.json',
  category: 'artifacts',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T10',
  inputSchema: artifactsForkInputSchema,
  async execute(snapshot, input, context: OperationContext) {
    const { beforeHash, artifacts } = readArtifactsState(snapshot);
    const orig = artifacts.find((a) => a.id === input.id);
    if (!orig) {
      throw new Error(`ARTIFACT_NOT_FOUND: SketchArtifact "${input.id}" not found.`);
    }

    const existingIds = new Set(artifacts.map((a) => a.id));
    let forkId = input.newId?.trim() || context.createId('artifact');
    if (input.newId?.trim() && existingIds.has(forkId)) {
      throw new Error(`ARTIFACT_ALREADY_EXISTS: SketchArtifact "${forkId}" already exists.`);
    }
    while (existingIds.has(forkId)) {
      forkId = `${forkId}-${Math.random().toString(36).slice(2, 6)}`;
    }

    const offset = input.offset ?? { x: 40, y: 40 };
    const forked: SketchArtifact = {
      ...orig,
      id: forkId,
      title: input.title ?? orig.title,
      x: orig.x + offset.x,
      y: orig.y + offset.y,
      updatedAt: Math.max(Date.now(), orig.updatedAt + 1),
    };

    const nextContent = serializeArtifacts([...artifacts, forked]);
    context.trace('artifacts:fork', { sourceId: orig.id, forkedId: forked.id, offset });

    return {
      artifact: forked,
      changes: [
        {
          path: ARTIFACTS_FILE_PATH,
          beforeHash,
          content: nextContent,
        },
      ],
    };
  },
};

// ─── 4. artifacts.promote ────────────────────────────────────────────────────

export const artifactsPromoteInputSchema = z.object({
  id: z.string().min(1).optional().describe('Artifact ID in _meta/artifacts.json to promote'),
  html: z.string().min(1).optional().describe('Inline HTML/JSX fragment to normalize and promote'),
  targetFile: z.string().optional().describe('Target page file path (defaults to page.client.tsx or primary page)'),
  filePath: z.string().optional().describe('Alias for targetFile'),
  parentId: z.string().min(1).optional().describe('Parent container data-id to insert promoted fragment into'),
  targetId: z.string().min(1).optional().describe('Reference node data-id for relative placement'),
  where: z.enum(['before', 'after', 'prepend', 'append', 'inside']).optional(),
  insertIndex: z.number().int().nonnegative().optional(),
  removeArtifact: z.boolean().optional().default(false).describe('Remove the source artifact from _meta/artifacts.json after promotion'),
}).refine((val) => Boolean(val.id) !== Boolean(val.html), {
  message: 'Provide exactly one of "id" or "html" (not both, not neither).',
});
export type ArtifactsPromoteInput = z.input<typeof artifactsPromoteInputSchema>;

export const artifactsPromoteOperation: Operation<
  ArtifactsPromoteInput,
  {
    rootId: string;
    insertedIds: string[];
    targetFile: string;
    artifactId?: string;
    removedArtifact: boolean;
    changes: FileChange[];
  }
> = {
  name: 'artifacts.promote',
  description: 'Normalize a null-origin HTML sketch artifact (or inline HTML) to canonical Revyme TSX via fragments.insert',
  category: 'artifacts',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T10',
  inputSchema: artifactsPromoteInputSchema,
  async execute(snapshot, input, context: OperationContext) {
    const hasId = Boolean(input.id && input.id.trim());
    const hasHtml = Boolean(input.html && input.html.trim());
    if (hasId === hasHtml) {
      throw new Error('VALIDATION_ERROR: Provide exactly one of "id" or "html" (not both, not neither) for artifacts.promote.');
    }

    const { beforeHash, artifacts } = readArtifactsState(snapshot);
    let sourceHtml = input.html;
    const artifactId = input.id;

    if (sourceHtml === undefined && artifactId !== undefined) {
      const found = artifacts.find((a) => a.id === artifactId);
      if (!found) {
        throw new Error(`ARTIFACT_NOT_FOUND: SketchArtifact "${artifactId}" not found.`);
      }
      sourceHtml = found.html;
    }

    const normalizedFragment = normalizeHtmlToJsx(sourceHtml ?? '');
    if (!normalizedFragment) {
      throw new Error('INVALID_ARTIFACT_HTML: Normalized HTML/JSX fragment is empty.');
    }

    const insertResult = await fragmentsInsertOperation.execute(
      snapshot,
      {
        targetFile: input.targetFile ?? input.filePath,
        parentId: input.parentId ?? (!input.targetId ? 'root' : undefined),
        targetId: input.targetId,
        where: input.where,
        insertIndex: input.insertIndex,
        fragment: normalizedFragment,
      },
      context,
    );

    const changes: FileChange[] = [...insertResult.changes];
    let removedArtifact = false;

    if (input.removeArtifact && artifactId) {
      const remaining = artifacts.filter((a) => a.id !== artifactId);
      if (remaining.length !== artifacts.length) {
        changes.push({
          path: ARTIFACTS_FILE_PATH,
          beforeHash,
          content: serializeArtifacts(remaining),
        });
        removedArtifact = true;
      }
    }

    context.trace('artifacts:promote', {
      artifactId,
      targetFile: insertResult.targetFile,
      rootId: insertResult.rootId,
      insertedCount: insertResult.insertedIds.length,
      removedArtifact,
    });

    return {
      rootId: insertResult.rootId,
      insertedIds: insertResult.insertedIds,
      targetFile: insertResult.targetFile,
      ...(artifactId ? { artifactId } : {}),
      removedArtifact,
      changes,
    };
  },
};

// ─── Registry Registration ───────────────────────────────────────────────────

defaultRegistry.register(artifactsCreateOperation);
defaultRegistry.register(artifactsUpdateOperation);
defaultRegistry.register(artifactsForkOperation);
defaultRegistry.register(artifactsPromoteOperation);
