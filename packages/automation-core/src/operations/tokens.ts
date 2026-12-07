// packages/automation-core/src/operations/tokens.ts
import { z } from 'zod';
import type { Operation, FileChange, Snapshot } from '../contracts';
import { defaultRegistry } from '../registry';
import {
  parsePresetTokens,
  addPresetTokenToCSS,
  updatePresetTokenInCSS,
  removePresetTokenFromCSS,
} from '@/code/generation/preset-gen';
import {
  migrateLegacyDarkBlock,
  addDarkTokenValueToCSS,
  removeDarkTokenFromCSS,
} from '@/code/project/preset-ops';
import { parseJSXToNodes } from '@/code/parsing/parser';
import { validateDimensionPresetTokenWrite } from '@/shared/dimension-presets';
import type { PresetToken } from '@/shared/types';

const DARK_BLOCK_REGEX = /(:root\.dark\s*\{)([\s\S]*?)(\})/;
const LEGACY_DARK_REGEX = /\[data-theme="dark"\]\s*\{([\s\S]*?)\}\s*/;

/** Token names must round-trip through CSS custom properties. */
export const TOKEN_NAME_SCHEMA = z.string().regex(/^(--)?[A-Za-z_][A-Za-z0-9_-]*$/, 'Token name must be a valid CSS custom-property identifier');
const TOKEN_CATEGORY_SCHEMA = z.enum([
  'color',
  'typography',
  'spacing',
  'margin',
  'radius',
  'shadow',
  'border',
  'image',
  'video',
  'other',
]);
/** A value carrying a declaration or block delimiter would corrupt the sheet. */
const CSS_VALUE_DELIMITER_RE = /[;{}\n\r]/;

export function getDarkTokenValueFromCSS(css: string, tokenName: string): string | null {
  const propRegex = new RegExp(`--${tokenName}:\\s*([^;]+);`);
  const darkMatch = css.match(DARK_BLOCK_REGEX);
  if (darkMatch) {
    const m = darkMatch[2].match(propRegex);
    if (m) return m[1].trim();
  }
  const legacyMatch = css.match(LEGACY_DARK_REGEX);
  if (legacyMatch) {
    const m = legacyMatch[1].match(propRegex);
    if (m) return m[1].trim();
  }
  return null;
}

export interface TokenUsage {
  tokenName: string;
  filePath: string;
  nodeId?: string;
  nodeName?: string;
}

export function scanTokenUsage(files: ReadonlyMap<string, string>): Map<string, TokenUsage[]> {
  const result = new Map<string, TokenUsage[]>();
  const isLayoutFile = (p: string) => /\/(?:layout|LayoutClient)\.tsx$/.test(p);
  const targets = Array.from(files.keys()).filter((p) =>
    (p.startsWith('app/') && (p.endsWith('.tsx') || p.endsWith('.css')) && !isLayoutFile(p)) ||
    (p.startsWith('components/') && (p.endsWith('.tsx') || p.endsWith('.css')))
  );

  for (const filePath of targets) {
    const code = files.get(filePath);
    if (!code || !code.includes('var(--')) continue;

    let nodeMap: Map<string, { name?: string; type?: string }> | null = null;
    if (filePath.endsWith('.tsx')) {
      try {
        const parsed = parseJSXToNodes(code);
        nodeMap = new Map();
        for (const [id, n] of parsed) {
          nodeMap.set(id, { name: n.name, type: n.type });
        }
      } catch {
        nodeMap = null;
      }
    }

    const varRegex = /var\(\s*--([a-zA-Z0-9_-]+)/g;
    let match: RegExpExecArray | null;
    const seen = new Set<string>();

    while ((match = varRegex.exec(code)) !== null) {
      const tokenName = match[1];
      let nodeId: string | undefined;
      let nodeName: string | undefined;

      if (nodeMap) {
        const prefix = code.slice(0, match.index);
        const dataIdMatch = [...prefix.matchAll(/data-id=["']([^"']+)["']/g)].pop();
        if (dataIdMatch) {
          nodeId = dataIdMatch[1];
          const node = nodeMap.get(nodeId);
          if (node) nodeName = node.name || node.type;
        }
      }

      const dedupeKey = `${tokenName}::${filePath}::${nodeId ?? 'file'}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const list = result.get(tokenName) ?? [];
      list.push({
        tokenName,
        filePath,
        nodeId,
        nodeName,
      });
      result.set(tokenName, list);
    }
  }

  return result;
}

export function findUnknownVarReferences(files: ReadonlyMap<string, string>): Array<{
  tokenName: string;
  filePath: string;
  nodeId?: string;
}> {
  const css = files.get('app/globals.css') ?? '';
  const declaredTokens = new Set<string>();
  const declRegex = /--([a-zA-Z0-9_-]+)\s*:/g;
  let dm: RegExpExecArray | null;
  while ((dm = declRegex.exec(css)) !== null) {
    declaredTokens.add(dm[1]);
  }

  const usages = scanTokenUsage(files);
  const unknown: Array<{ tokenName: string; filePath: string; nodeId?: string }> = [];

  for (const [tokenName, list] of usages.entries()) {
    if (!declaredTokens.has(tokenName)) {
      for (const item of list) {
        unknown.push({
          tokenName,
          filePath: item.filePath,
          nodeId: item.nodeId,
        });
      }
    }
  }

  return unknown;
}

// 1. tokens.list
export const tokensListOperation: Operation<
  { category?: string; targetFile?: string },
  {
    tokens: Array<{
      name: string;
      value: string;
      category: string;
      darkValue: string | null;
    }>;
  }
> = {
  name: 'tokens.list',
  description: 'List design preset tokens in app/globals.css with category filtering and light/dark values',
  category: 'tokens',
  kind: 'read',
  permit: 'read',
  environment: 'headless',
  ownerTask: 'T08',
  inputSchema: z.object({
    category: z.string().optional(),
    targetFile: z.string().optional().default('app/globals.css'),
  }),
  async execute(snapshot, input) {
    const targetFile = input.targetFile || 'app/globals.css';
    const css = snapshot.files.get(targetFile) ?? '';
    let tokens = parsePresetTokens(css);

    if (input.category) {
      tokens = tokens.filter((t) => t.category === input.category);
    }

    const result = tokens.map((t) => ({
      name: t.name,
      value: t.value,
      category: t.category,
      darkValue: getDarkTokenValueFromCSS(css, t.name),
    }));

    return { tokens: result };
  },
};

// 2. tokens.get
export const tokensGetOperation: Operation<
  { name: string; targetFile?: string },
  {
    token: {
      name: string;
      value: string;
      category: string;
      darkValue: string | null;
    } | null;
  }
> = {
  name: 'tokens.get',
  description: 'Get a single design token by name with light and dark values',
  category: 'tokens',
  kind: 'read',
  permit: 'read',
  environment: 'headless',
  ownerTask: 'T08',
  inputSchema: z.object({
    name: z.string().min(1),
    targetFile: z.string().optional().default('app/globals.css'),
  }),
  async execute(snapshot, input) {
    const targetFile = input.targetFile || 'app/globals.css';
    const cleanName = input.name.replace(/^--/, '').trim();
    const css = snapshot.files.get(targetFile) ?? '';
    const tokens = parsePresetTokens(css);
    const token = tokens.find((t) => t.name === cleanName);

    if (!token) {
      return { token: null };
    }

    return {
      token: {
        name: token.name,
        value: token.value,
        category: token.category,
        darkValue: getDarkTokenValueFromCSS(css, token.name),
      },
    };
  },
};

// 3. tokens.set
export const tokensSetOperation: Operation<
  {
    name: string;
    value?: string;
    darkValue?: string;
    category?: PresetToken['category'];
    targetFile?: string;
  },
  {
    changes: FileChange[];
    token: {
      name: string;
      value: string;
      category: string;
      darkValue: string | null;
    } | null;
  }
> = {
  name: 'tokens.set',
  description: 'Create or update a design token in app/globals.css (supports empty string deletion, dark theme values)',
  category: 'tokens',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T08',
  inputSchema: z.object({
    name: TOKEN_NAME_SCHEMA,
    value: z.string().optional(),
    darkValue: z.string().optional(),
    category: TOKEN_CATEGORY_SCHEMA.optional(),
    targetFile: z.string().optional().default('app/globals.css'),
  }),
  async execute(snapshot, input) {
    const targetFile = input.targetFile || 'app/globals.css';
    const cleanName = input.name.replace(/^--/, '').trim();
    let css = snapshot.files.get(targetFile) ?? ':root {\n}\n';

    // Invariant 3: empty string means delete property
    if (input.value === '') {
      css = removePresetTokenFromCSS(css, cleanName);
    } else if (input.value !== undefined) {
      const existing = parsePresetTokens(css).find((t) => t.name === cleanName);
      if (existing) {
        css = updatePresetTokenInCSS(css, cleanName, input.value);
      } else {
        css = addPresetTokenToCSS(css, {
          name: cleanName,
          value: input.value,
          category: input.category || 'other',
        });
      }
    }

    if (input.darkValue === '') {
      css = removeDarkTokenFromCSS(css, cleanName);
    } else if (input.darkValue !== undefined) {
      css = addDarkTokenValueToCSS(css, cleanName, input.darkValue);
    }

    const changes: FileChange[] = [
      {
        path: targetFile,
        beforeHash: null,
        content: css,
      },
    ];

    const tokens = parsePresetTokens(css);
    const token = tokens.find((t) => t.name === cleanName);

    return {
      changes,
      token: token
        ? {
            name: token.name,
            value: token.value,
            category: token.category,
            darkValue: getDarkTokenValueFromCSS(css, token.name),
          }
        : null,
    };
  },
};

// 4. tokens.rename
export const tokensRenameOperation: Operation<
  {
    oldName: string;
    newName: string;
    updateReferences?: boolean;
    targetFile?: string;
  },
  {
    changes: FileChange[];
    updatedFiles: string[];
    occurrences: number;
  }
> = {
  name: 'tokens.rename',
  description: 'Rename a design token in app/globals.css and automatically update references across all project files',
  category: 'tokens',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T08',
  inputSchema: z.object({
    oldName: z.string().min(1),
    newName: z.string().regex(/^(--)?[A-Za-z_][A-Za-z0-9_-]*$/, 'Token name must be a valid CSS custom-property identifier'),
    updateReferences: z.boolean().optional().default(true),
    targetFile: z.string().optional().default('app/globals.css'),
  }),
  async execute(snapshot, input) {
    const targetFile = input.targetFile || 'app/globals.css';
    const oldClean = input.oldName.replace(/^--/, '').trim();
    const newClean = input.newName.replace(/^--/, '').trim();
    const shouldUpdateRefs = input.updateReferences ?? true;

    let css = snapshot.files.get(targetFile);
    if (!css) {
      throw new Error(`FILE_NOT_FOUND: Target file "${targetFile}" not found in project`);
    }

    // Replace --oldClean: with --newClean: in globals.css
    const escapedOld = oldClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const declRegex = new RegExp(`(--)${escapedOld}(\\s*:)`, 'g');
    if (!declRegex.test(css)) {
      throw new Error(`TOKEN_NOT_FOUND: Token "--${oldClean}" not found in "${targetFile}"`);
    }

    css = css.replace(declRegex, `$1${newClean}$2`);
    const changes: FileChange[] = [
      {
        path: targetFile,
        beforeHash: null,
        content: css,
      },
    ];

    const updatedFiles: string[] = [targetFile];
    let occurrences = 0;

    if (shouldUpdateRefs) {
      const varRegex = new RegExp(`var\\(\\s*--${escapedOld}(\\s*[,)])`, 'g');
      for (const [filePath, content] of snapshot.files.entries()) {
        if (filePath === targetFile) continue;
        if (!content.includes(`--${oldClean}`)) continue;

        let fileOccurrences = 0;
        const updatedContent = content.replace(varRegex, (match, suffix) => {
          fileOccurrences++;
          return `var(--${newClean}${suffix}`;
        });

        if (fileOccurrences > 0) {
          occurrences += fileOccurrences;
          updatedFiles.push(filePath);
          changes.push({
            path: filePath,
            beforeHash: null,
            content: updatedContent,
          });
        }
      }
    }

    return {
      changes,
      updatedFiles,
      occurrences,
    };
  },
};

// 5. tokens.remove
export const tokensRemoveOperation: Operation<
  {
    name: string;
    replacementToken?: string;
    force?: boolean;
    targetFile?: string;
  },
  {
    changes: FileChange[];
    removedName: string;
    replacedReferences: number;
  }
> = {
  name: 'tokens.remove',
  description: 'Remove a token from app/globals.css with safe reference validation and optional replacement',
  category: 'tokens',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T08',
  inputSchema: z.object({
    name: z.string().min(1),
    replacementToken: z.string().optional(),
    force: z.boolean().optional().default(false),
    targetFile: z.string().optional().default('app/globals.css'),
  }),
  async execute(snapshot, input) {
    const targetFile = input.targetFile || 'app/globals.css';
    const cleanName = input.name.replace(/^--/, '').trim();
    let css = snapshot.files.get(targetFile);

    if (!css) {
      throw new Error(`FILE_NOT_FOUND: Target file "${targetFile}" not found in project`);
    }

    const usagesMap = scanTokenUsage(snapshot.files);
    const usages = usagesMap.get(cleanName) ?? [];

    let replacedReferences = 0;
    const changes: FileChange[] = [];

    if (usages.length > 0) {
      if (!input.force && !input.replacementToken) {
        throw new Error(
          `TOKEN_IN_USE: Token "--${cleanName}" is still used by ${usages.length} element(s) (e.g. ${usages[0].filePath}). Provide replacementToken or set force: true to remove.`,
        );
      }

      if (input.replacementToken) {
        const cleanReplacement = input.replacementToken.replace(/^--/, '').trim();
        const escapedOld = cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const varRegex = new RegExp(`var\\(\\s*--${escapedOld}(\\s*[,)])`, 'g');

        for (const [filePath, content] of snapshot.files.entries()) {
          if (filePath === targetFile) continue;
          if (!content.includes(`--${cleanName}`)) continue;

          let count = 0;
          const updatedContent = content.replace(varRegex, (_match, suffix) => {
            count++;
            return `var(--${cleanReplacement}${suffix}`;
          });

          if (count > 0) {
            replacedReferences += count;
            changes.push({
              path: filePath,
              beforeHash: null,
              content: updatedContent,
            });
          }
        }
      }
    }

    css = removePresetTokenFromCSS(css, cleanName);
    css = removeDarkTokenFromCSS(css, cleanName);

    changes.push({
      path: targetFile,
      beforeHash: null,
      content: css,
    });

    return {
      changes,
      removedName: cleanName,
      replacedReferences,
    };
  },
};

// 6. tokens.usage
export const tokensUsageOperation: Operation<
  { names?: string[] },
  {
    usages: Record<string, TokenUsage[]>;
    totalOccurrences: number;
  }
> = {
  name: 'tokens.usage',
  description: 'Scan the project files for all usages of design tokens and return detailed node and file mappings',
  category: 'tokens',
  kind: 'read',
  permit: 'read',
  environment: 'headless',
  ownerTask: 'T08',
  inputSchema: z.object({
    names: z.array(z.string()).optional(),
  }),
  async execute(snapshot, input) {
    const usagesMap = scanTokenUsage(snapshot.files);
    const result: Record<string, TokenUsage[]> = {};
    let totalOccurrences = 0;

    const filterNames = input.names?.map((n) => n.replace(/^--/, '').trim());

    for (const [tokenName, list] of usagesMap.entries()) {
      if (filterNames && !filterNames.includes(tokenName)) continue;
      result[tokenName] = list;
      totalOccurrences += list.length;
    }

    return {
      usages: result,
      totalOccurrences,
    };
  },
};

// 7. tokens.validate
export const tokensValidateOperation: Operation<
  Record<string, never>,
  {
    isValid: boolean;
    unknownReferences: Array<{ tokenName: string; filePath: string; nodeId?: string }>;
  }
> = {
  name: 'tokens.validate',
  description: 'Verify that all var(--token) references across project files correspond to declared design tokens in app/globals.css',
  category: 'tokens',
  kind: 'read',
  permit: 'read',
  environment: 'headless',
  ownerTask: 'T08',
  inputSchema: z.object({}),
  async execute(snapshot) {
    const unknown = findUnknownVarReferences(snapshot.files);
    return {
      isValid: unknown.length === 0,
      unknownReferences: unknown,
    };
  },
};

// 8. tokens.batchSet
// Re-theming a project used to take one tokens.set per token (15-30 calls for
// a palette). Every entry is validated FIRST — the same name rule as
// tokens.set, and the editor's pixel rule for spacing/margin/radius presets —
// so a rejected batch leaves the file untouched, and the whole batch lands as
// ONE change: light values in :root, dark values in :root.dark.
export const tokensBatchSetOperation: Operation<
  {
    tokens: Array<{
      name: string;
      value: string;
      darkValue?: string;
      category?: PresetToken['category'];
    }>;
    targetFile?: string;
  },
  {
    changes: FileChange[];
    tokens: Array<{
      name: string;
      value: string | null;
      category: string | null;
      darkValue: string | null;
    }>;
  }
> = {
  name: 'tokens.batchSet',
  description: 'Create, update or delete many design tokens in app/globals.css atomically (light + dark values; empty value deletes). Spacing/margin/radius values must use px.',
  category: 'tokens',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T08',
  inputSchema: z.object({
    tokens: z
      .array(
        z.object({
          name: TOKEN_NAME_SCHEMA,
          value: z.string(),
          darkValue: z.string().optional(),
          category: TOKEN_CATEGORY_SCHEMA.optional(),
        }),
      )
      .min(1),
    targetFile: z.string().optional().default('app/globals.css'),
  }),
  async execute(snapshot, input) {
    const targetFile = input.targetFile || 'app/globals.css';
    const css = snapshot.files.get(targetFile) ?? ':root {\n}\n';
    const existingTokens = parsePresetTokens(css);

    // ── Validate everything before touching the sheet ──────────────────────
    const seen = new Set<string>();
    const entries = input.tokens.map((entry) => {
      const name = entry.name.replace(/^--/, '').trim();
      const value = entry.value.trim();
      const darkValue = entry.darkValue?.trim();
      if (seen.has(name)) throw new Error(`DUPLICATE_TOKEN: "--${name}" appears more than once in the batch`);
      seen.add(name);
      if (CSS_VALUE_DELIMITER_RE.test(value) || (darkValue !== undefined && CSS_VALUE_DELIMITER_RE.test(darkValue))) {
        throw new Error(`INVALID_TOKEN_VALUE: "--${name}" carries a ";", "{" or "}" — a value is one CSS declaration value`);
      }
      // Invariant 3: an empty value deletes the token, so only real values are checked.
      if (value !== '') {
        const validation = validateDimensionPresetTokenWrite(name, value, entry.category, existingTokens);
        if (validation.error) {
          throw new Error(`INVALID_DIMENSION_TOKEN: --${name}: ${validation.error}`);
        }
      }
      return { name, value, darkValue, category: entry.category };
    });

    // ── Apply on one CSS string ────────────────────────────────────────────
    let nextCss = css;
    for (const { name, value, darkValue, category } of entries) {
      if (value === '') {
        nextCss = removePresetTokenFromCSS(nextCss, name);
      } else if (existingTokens.some((token) => token.name === name)) {
        nextCss = updatePresetTokenInCSS(nextCss, name, value);
      } else {
        nextCss = addPresetTokenToCSS(nextCss, { name, value, category: category ?? 'other' });
      }

      if (darkValue === '') nextCss = removeDarkTokenFromCSS(nextCss, name);
      else if (darkValue !== undefined) nextCss = addDarkTokenValueToCSS(nextCss, name, darkValue);
    }

    const after = parsePresetTokens(nextCss);
    const tokens = entries.map(({ name }) => {
      const token = after.find((item) => item.name === name);
      return {
        name,
        value: token?.value ?? null,
        category: token?.category ?? null,
        darkValue: getDarkTokenValueFromCSS(nextCss, name),
      };
    });

    return {
      changes: [
        {
          path: targetFile,
          beforeHash: null,
          content: nextCss,
        },
      ],
      tokens,
    };
  },
};

// Register token operations
defaultRegistry.register(tokensListOperation);
defaultRegistry.register(tokensGetOperation);
defaultRegistry.register(tokensSetOperation);
defaultRegistry.register(tokensBatchSetOperation);
defaultRegistry.registerAlias('tokens.batch_set', 'tokens.batchSet');
defaultRegistry.registerAlias('tokens.setBatch', 'tokens.batchSet');
defaultRegistry.register(tokensRenameOperation);
defaultRegistry.register(tokensRemoveOperation);
defaultRegistry.register(tokensUsageOperation);
defaultRegistry.register(tokensValidateOperation);
