// packages/automation-core/src/operations/css-rules.ts
import { z } from 'zod';
import type { Operation, FileChange, Snapshot } from '../contracts';
import { defaultRegistry } from '../registry';
import { extractStyleCSS } from '@/code/parsing/parser';
import {
  parseCssClassRules,
  extractProjectClassNames,
  type CssRuleEntry,
} from '@/code/parsing/css-rules-parser';
import {
  updateClassRuleInCode,
  removeClassRuleInCode,
  updatePageStyleClassRuleInCode,
} from '@/code/generation/class-style-gen';
import { resolveBreakpointWidth } from './styles';

const DEFAULT_GLOBALS_PATH = 'app/globals.css';
const PAGE_STYLE_BLOCK_REGEX = /(<style\b[^>]*>\s*\{[`'])([\s\S]*?)([`']\}\s*<\/style>)/s;

function findPrimaryPagePath(snapshot: Snapshot): string | undefined {
  if (snapshot.scope?.filePath && snapshot.files.has(snapshot.scope.filePath)) {
    const scoped = snapshot.scope.filePath;
    if (!scoped.endsWith('.css')) return scoped;
  }
  if (snapshot.files.has('app/page.client.tsx')) return 'app/page.client.tsx';
  for (const key of snapshot.files.keys()) {
    if (key.endsWith('page.client.tsx') || key === 'page.client.tsx') return key;
  }
  for (const key of snapshot.files.keys()) {
    if (key.endsWith('page.tsx') || key === 'page.tsx') return key;
  }
  return undefined;
}

function resolveCssFileTarget(snapshot: Snapshot, filePath?: string): string {
  return filePath?.trim() || DEFAULT_GLOBALS_PATH;
}

function validateClassSelector(rawSelector: string): string {
  const normalized = rawSelector.trim().replace(/\s+/g, ' ');
  const parsed = parseCssClassRules(`${normalized} { color: inherit; }`, '__validate__', 'globals');
  if (parsed.length !== 1) {
    throw new Error(
      `INVALID_SELECTOR: Selector "${rawSelector}" must be a single class-anchored selector starting with "." (e.g. ".card", ".card:hover", ".card:hover img").`,
    );
  }
  return parsed[0].selector;
}

function sanitizeClassStyles(styles: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, rawVal] of Object.entries(styles)) {
    if (typeof rawVal !== 'string') continue;
    const stripped = rawVal.replace(/\s*!important\s*$/i, '').trim();
    // Empty string '' means delete property (Revyme Invariant 3); preserve it.
    out[key] = rawVal === '' ? '' : stripped;
  }
  return out;
}

function resolveOptionalBreakpoint(
  breakpoint: string | number | undefined,
  snapshot: Snapshot,
  targetPath: string,
): number | undefined {
  if (breakpoint === undefined) return undefined;
  if (typeof breakpoint === 'string' && breakpoint.trim().toLowerCase() === 'base') {
    return undefined;
  }
  const pagePath = targetPath.endsWith('.css') ? findPrimaryPagePath(snapshot) : targetPath;
  const pageCode = pagePath ? snapshot.files.get(pagePath) : undefined;
  return resolveBreakpointWidth(breakpoint, pageCode, snapshot);
}

function removePageStyleClassRule(pageCode: string, selector: string, mediaMaxWidth?: number): string {
  const match = PAGE_STYLE_BLOCK_REGEX.exec(pageCode);
  if (!match) return pageCode;
  const [fullMatch, prefix, existingCSS, suffix] = match;
  const nextCSS = removeClassRuleInCode(existingCSS, selector, mediaMaxWidth);
  if (nextCSS === existingCSS) return pageCode;
  return (
    pageCode.slice(0, match.index) +
    prefix +
    nextCSS +
    suffix +
    pageCode.slice(match.index + fullMatch.length)
  );
}

const cssRuleInputSchema = z.object({
  selector: z.string().min(1).describe('Class-anchored CSS selector (e.g. ".card", ".card:hover", ".card:hover img")'),
  styles: z.record(z.string(), z.string()).describe('CSS declarations (camelCase or kebab-case). Empty string "" deletes a property; !important is stripped.'),
  breakpoint: z.union([z.string(), z.number()]).optional().describe('Optional responsive breakpoint ("tablet", "mobile", "md", "sm", or pixel width)'),
  layer: z.string().optional(),
  keepEmpty: z.boolean().optional(),
}).strict();

// 1. cssRules.list
export const cssRulesListOperation: Operation<
  { filePath?: string },
  { rules: CssRuleEntry[]; classNames: string[] }
> = {
  name: 'cssRules.list',
  description: 'List parsed CSS class rules from app/globals.css and the active page <style> block (or a specific filePath)',
  category: 'cssRules',
  kind: 'read',
  permit: 'read',
  environment: 'headless',
  ownerTask: 'T26',
  inputSchema: z.object({
    filePath: z.string().optional().describe('Optional CSS or TSX file path to inspect; defaults to app/globals.css + active page'),
  }).strict(),
  async execute(snapshot, input) {
    if (input.filePath) {
      if (!snapshot.files.has(input.filePath)) {
        throw new Error(`FILE_NOT_FOUND: Target file "${input.filePath}" not found in snapshot`);
      }
      const code = snapshot.files.get(input.filePath)!;
      const rules = input.filePath.endsWith('.css')
        ? parseCssClassRules(code, input.filePath, 'globals')
        : parseCssClassRules(extractStyleCSS(code), input.filePath, 'page-style');
      return { rules, classNames: extractProjectClassNames(rules) };
    }

    const rules: CssRuleEntry[] = [];
    const globalsCSS = snapshot.files.get(DEFAULT_GLOBALS_PATH);
    if (globalsCSS !== undefined) {
      rules.push(...parseCssClassRules(globalsCSS, DEFAULT_GLOBALS_PATH, 'globals'));
    }

    const pagePath = findPrimaryPagePath(snapshot);
    if (pagePath) {
      const pageCode = snapshot.files.get(pagePath) ?? '';
      const pageCSS = extractStyleCSS(pageCode);
      if (pageCSS) {
        rules.push(...parseCssClassRules(pageCSS, pagePath, 'page-style'));
      }
    }

    return { rules, classNames: extractProjectClassNames(rules) };
  },
};

// 2. cssRules.set
export const cssRulesSetOperation: Operation<
  {
    filePath?: string;
    selector: string;
    styles: Record<string, string>;
    breakpoint?: string | number;
    layer?: string;
    keepEmpty?: boolean;
  },
  { filePath: string; selector: string; mediaMaxWidth?: number; changes: FileChange[] }
> = {
  name: 'cssRules.set',
  description: 'Create or update an unlayered CSS class rule (without !important) in app/globals.css or a page <style> block',
  category: 'cssRules',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T26',
  inputSchema: cssRuleInputSchema.extend({
    filePath: z.string().optional().describe('Target CSS or page TSX file path (defaults to "app/globals.css")'),
  }).strict(),
  async execute(snapshot, input) {
    const targetPath = resolveCssFileTarget(snapshot, input.filePath);
    const selector = validateClassSelector(input.selector);
    const styles = sanitizeClassStyles(input.styles);
    const mediaMaxWidth = resolveOptionalBreakpoint(input.breakpoint, snapshot, targetPath);

    let nextContent: string;
    if (targetPath.endsWith('.css')) {
      if (targetPath !== DEFAULT_GLOBALS_PATH && !snapshot.files.has(targetPath)) {
        throw new Error(`FILE_NOT_FOUND: Target file "${targetPath}" not found in snapshot`);
      }
      const existing = snapshot.files.get(targetPath) ?? '';
      nextContent = updateClassRuleInCode(existing, selector, styles, {
        ...(mediaMaxWidth !== undefined ? { mediaMaxWidth } : {}),
        ...(input.layer ? { layer: input.layer } : {}),
        ...(input.keepEmpty ? { keepEmpty: true } : {}),
      });
    } else {
      if (!snapshot.files.has(targetPath)) {
        throw new Error(`FILE_NOT_FOUND: Target file "${targetPath}" not found in snapshot`);
      }
      const existing = snapshot.files.get(targetPath)!;
      nextContent = updatePageStyleClassRuleInCode(existing, selector, styles, {
        ...(mediaMaxWidth !== undefined ? { mediaMaxWidth } : {}),
        ...(input.keepEmpty ? { keepEmpty: true } : {}),
      });
    }

    return {
      filePath: targetPath,
      selector,
      ...(mediaMaxWidth !== undefined ? { mediaMaxWidth } : {}),
      changes: [
        {
          path: targetPath,
          beforeHash: null,
          content: nextContent,
        },
      ],
    };
  },
};

// 3. cssRules.batchSet
export const cssRulesBatchSetOperation: Operation<
  {
    filePath?: string;
    rules: Array<{
      selector: string;
      styles: Record<string, string>;
      breakpoint?: string | number;
      layer?: string;
      keepEmpty?: boolean;
    }>;
  },
  { filePath: string; count: number; changes: FileChange[] }
> = {
  name: 'cssRules.batchSet',
  description: 'Create or update multiple unlayered CSS class rules (without !important) in one atomic file change',
  category: 'cssRules',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T26',
  inputSchema: z.object({
    filePath: z.string().optional().describe('Target CSS or page TSX file path (defaults to "app/globals.css")'),
    rules: z.array(cssRuleInputSchema).min(1),
  }).strict(),
  async execute(snapshot, input) {
    const targetPath = resolveCssFileTarget(snapshot, input.filePath);
    const isCssFile = targetPath.endsWith('.css');

    if ((isCssFile && targetPath !== DEFAULT_GLOBALS_PATH && !snapshot.files.has(targetPath)) || (!isCssFile && !snapshot.files.has(targetPath))) {
      throw new Error(`FILE_NOT_FOUND: Target file "${targetPath}" not found in snapshot`);
    }

    let nextContent = snapshot.files.get(targetPath) ?? '';

    for (const rule of input.rules) {
      const selector = validateClassSelector(rule.selector);
      const styles = sanitizeClassStyles(rule.styles);
      const mediaMaxWidth = resolveOptionalBreakpoint(rule.breakpoint, snapshot, targetPath);

      if (isCssFile) {
        nextContent = updateClassRuleInCode(nextContent, selector, styles, {
          ...(mediaMaxWidth !== undefined ? { mediaMaxWidth } : {}),
          ...(rule.layer ? { layer: rule.layer } : {}),
          ...(rule.keepEmpty ? { keepEmpty: true } : {}),
        });
      } else {
        nextContent = updatePageStyleClassRuleInCode(nextContent, selector, styles, {
          ...(mediaMaxWidth !== undefined ? { mediaMaxWidth } : {}),
          ...(rule.keepEmpty ? { keepEmpty: true } : {}),
        });
      }
    }

    return {
      filePath: targetPath,
      count: input.rules.length,
      changes: [
        {
          path: targetPath,
          beforeHash: null,
          content: nextContent,
        },
      ],
    };
  },
};

// 4. cssRules.remove
export const cssRulesRemoveOperation: Operation<
  { filePath?: string; selector: string; breakpoint?: string | number },
  { filePath: string; selector: string; mediaMaxWidth?: number; changes: FileChange[] }
> = {
  name: 'cssRules.remove',
  description: 'Remove a CSS class rule (and any now-empty @media wrapper) from app/globals.css or a page <style> block',
  category: 'cssRules',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T26',
  inputSchema: z.object({
    filePath: z.string().optional().describe('Target CSS or page TSX file path (defaults to "app/globals.css")'),
    selector: z.string().min(1),
    breakpoint: z.union([z.string(), z.number()]).optional(),
  }).strict(),
  async execute(snapshot, input) {
    const targetPath = resolveCssFileTarget(snapshot, input.filePath);
    const selector = validateClassSelector(input.selector);
    const mediaMaxWidth = resolveOptionalBreakpoint(input.breakpoint, snapshot, targetPath);

    let nextContent: string;
    if (targetPath.endsWith('.css')) {
      if (targetPath !== DEFAULT_GLOBALS_PATH && !snapshot.files.has(targetPath)) {
        throw new Error(`FILE_NOT_FOUND: Target file "${targetPath}" not found in snapshot`);
      }
      const existing = snapshot.files.get(targetPath) ?? '';
      nextContent = removeClassRuleInCode(existing, selector, mediaMaxWidth);
    } else {
      if (!snapshot.files.has(targetPath)) {
        throw new Error(`FILE_NOT_FOUND: Target file "${targetPath}" not found in snapshot`);
      }
      const existing = snapshot.files.get(targetPath)!;
      nextContent = removePageStyleClassRule(existing, selector, mediaMaxWidth);
    }

    return {
      filePath: targetPath,
      selector,
      ...(mediaMaxWidth !== undefined ? { mediaMaxWidth } : {}),
      changes: [
        {
          path: targetPath,
          beforeHash: null,
          content: nextContent,
        },
      ],
    };
  },
};

defaultRegistry.register(cssRulesListOperation);
defaultRegistry.register(cssRulesSetOperation);
defaultRegistry.register(cssRulesBatchSetOperation);
defaultRegistry.register(cssRulesRemoveOperation);
