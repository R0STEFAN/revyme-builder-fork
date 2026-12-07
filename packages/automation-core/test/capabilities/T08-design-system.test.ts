// packages/automation-core/test/capabilities/T08-design-system.test.ts
import { describe, it, expect } from 'vitest';
import type { Snapshot, OperationContext, FileChange } from '../../src/contracts';
import {
  tokensListOperation,
  tokensGetOperation,
  tokensSetOperation,
  tokensBatchSetOperation,
  tokensRenameOperation,
  tokensRemoveOperation,
  tokensUsageOperation,
  tokensValidateOperation,
} from '../../src/operations/tokens';
import {
  presetsListOperation,
  presetsSetOperation,
  presetsApplyOperation,
  presetsFoldersCreateOperation,
  presetsFoldersListOperation,
} from '../../src/operations/presets';
import {
  typographyListOperation,
  typographyGetOperation,
  typographySetOperation,
  typographyApplyOperation,
  typographyDetachOperation,
  typographyRemoveOperation,
  typographyBatchUpdateOperation,
  groupTypographyPresets,
} from '../../src/operations/typography';
import {
  fontsCatalogOperation,
  fontsImportOperation,
  fontsWorkspaceAddOperation,
  fontsWorkspaceRemoveOperation,
  fontsPreloadOperation,
  fontsTransformNextFontOperation,
} from '../../src/operations/fonts';
import { defaultRegistry } from '../../src/registry';
import { createEmptyProject } from '@/code/project/project-fs';
import { parsePresetTokens } from '@/code/generation/preset-gen';

const mockContext: OperationContext = {
  createId: (kind = 'id') => `${kind}-test-123`,
  signal: new AbortController().signal,
  trace: () => {},
  adapters: {},
};

function createMockSnapshot(files: Record<string, string>): Snapshot {
  return {
    scope: { projectId: 'p1', branchId: 'main' },
    revision: 1,
    files: new Map(Object.entries(files)),
    config: {},
  };
}

function applyChanges(files: Map<string, string>, changes: FileChange[]): void {
  for (const change of changes) {
    if (change.content === null) {
      files.delete(change.path);
    } else {
      files.set(change.path, change.content);
    }
  }
}

describe('T08: Design System — Tokens, Presets, Themes, Typography and Fonts', () => {
  it('rejects token identifiers that cannot round-trip through CSS custom properties', () => {
    expect(tokensSetOperation.inputSchema.safeParse({
      name: 'spacing-Page Gutter',
      value: 'clamp(16px, 5vw, 72px)',
    }).success).toBe(false);
    expect(tokensRenameOperation.inputSchema.safeParse({
      oldName: 'radius-card',
      newName: 'Marquee Round',
    }).success).toBe(false);
    expect(tokensRenameOperation.inputSchema.safeParse({
      oldName: 'radius-card',
      newName: 'radius-marquee-round',
    }).success).toBe(true);
  });

  it('manages brand tokens, light/dark themes, and Invariant 3 empty-string deletion', async () => {
    const initialFiles = {
      'app/globals.css': `/* Design Tokens — Presets */
:root {
  /* Colors */
  --color-brand: #6366f1;
}

:root.dark {
  --color-brand: #818cf8;
}
`,
    };

    let snapshot = createMockSnapshot(initialFiles);

    // 1. Read token list
    const listRes = await tokensListOperation.execute(snapshot, {}, mockContext);
    expect(listRes.tokens).toHaveLength(1);
    expect(listRes.tokens[0].name).toBe('color-brand');
    expect(listRes.tokens[0].value).toBe('#6366f1');
    expect(listRes.tokens[0].darkValue).toBe('#818cf8');

    // 2. Set new surface token with light and dark values
    const setRes = await tokensSetOperation.execute(
      snapshot,
      {
        name: 'color-surface',
        value: '#ffffff',
        darkValue: '#121212',
        category: 'color',
      },
      mockContext,
    );

    const mutableFiles = new Map(snapshot.files);
    applyChanges(mutableFiles, setRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    const globalsCss = snapshot.files.get('app/globals.css')!;
    expect(globalsCss).toContain('--color-surface: #ffffff;');
    expect(globalsCss).toContain('--color-surface: #121212;');

    // 3. Test empty-string deletion: clearing dark value only
    const clearDarkRes = await tokensSetOperation.execute(
      snapshot,
      {
        name: 'color-surface',
        darkValue: '',
      },
      mockContext,
    );
    applyChanges(mutableFiles, clearDarkRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    const getRes = await tokensGetOperation.execute(snapshot, { name: 'color-surface' }, mockContext);
    expect(getRes.token?.value).toBe('#ffffff');
    expect(getRes.token?.darkValue).toBeNull();

    // 4. Test complete deletion of token with empty string
    const clearTokenRes = await tokensSetOperation.execute(
      snapshot,
      {
        name: 'color-surface',
        value: '',
      },
      mockContext,
    );
    applyChanges(mutableFiles, clearTokenRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    const checkDeleted = await tokensGetOperation.execute(snapshot, { name: 'color-surface' }, mockContext);
    expect(checkDeleted.token).toBeNull();
  });

  it('renames tokens updating references across project and guards deletion of in-use tokens', async () => {
    const initialFiles = {
      'app/globals.css': `:root {
  --color-brand: #6366f1;
  --color-secondary: #ec4899;
}
`,
      'app/page.tsx': `export default function Page() {
  return (
    <div data-id="box-1" style={{ backgroundColor: 'var(--color-brand)' }}>
      <span data-id="text-1" style={{ color: 'var(--color-brand)' }}>Hello</span>
    </div>
  );
}`,
      'components/Card.tsx': `export function Card() {
  return <div data-id="card-1" style={{ border: '1px solid var(--color-brand)' }}>Card</div>;
}`,
    };

    let snapshot = createMockSnapshot(initialFiles);

    // 1. Scan usages
    const usageRes = await tokensUsageOperation.execute(snapshot, {}, mockContext);
    expect(usageRes.usages['color-brand']).toBeDefined();
    expect(usageRes.usages['color-brand'].length).toBeGreaterThanOrEqual(2);

    // 2. Renaming --color-brand to --color-primary updates all references
    const renameRes = await tokensRenameOperation.execute(
      snapshot,
      {
        oldName: 'color-brand',
        newName: 'color-primary',
        updateReferences: true,
      },
      mockContext,
    );

    const mutableFiles = new Map(snapshot.files);
    applyChanges(mutableFiles, renameRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    expect(snapshot.files.get('app/globals.css')).toContain('--color-primary: #6366f1;');
    expect(snapshot.files.get('app/page.tsx')).toContain("var(--color-primary)");
    expect(snapshot.files.get('components/Card.tsx')).toContain("var(--color-primary)");
    expect(snapshot.files.get('app/page.tsx')).not.toContain("var(--color-brand)");

    // 3. Attempting to remove in-use token without replacement or force fails safely
    await expect(
      tokensRemoveOperation.execute(
        snapshot,
        {
          name: 'color-primary',
          force: false,
        },
        mockContext,
      ),
    ).rejects.toThrow(/TOKEN_IN_USE/);

    // 4. Removing in-use token WITH replacementToken rebinds references
    const removeWithReplace = await tokensRemoveOperation.execute(
      snapshot,
      {
        name: 'color-primary',
        replacementToken: 'color-secondary',
      },
      mockContext,
    );

    applyChanges(mutableFiles, removeWithReplace.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    expect(snapshot.files.get('app/globals.css')).not.toContain('--color-primary:');
    expect(snapshot.files.get('app/page.tsx')).toContain("var(--color-secondary)");
    expect(snapshot.files.get('components/Card.tsx')).toContain("var(--color-secondary)");

    // 5. Validation passes (no dead var references)
    const validateRes = await tokensValidateOperation.execute(snapshot, {}, mockContext);
    expect(validateRes.isValid).toBe(true);
  });

  it('manages compound presets (borders, shadows, radius) and organizational folders', async () => {
    const initialFiles = {
      'app/globals.css': `:root {
}\n`,
      'app/page.tsx': `export default function Page() {
  return <div data-id="card-root" style={{ padding: '20px' }}>Content</div>;
}`,
    };

    let snapshot = createMockSnapshot(initialFiles);
    const mutableFiles = new Map(snapshot.files);

    // 1. Create a folder for border presets
    const folderRes = await presetsFoldersCreateOperation.execute(
      snapshot,
      {
        category: 'border',
        name: 'Cards & Containers',
      },
      mockContext,
    );
    applyChanges(mutableFiles, folderRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    expect(folderRes.folder.name).toBe('Cards & Containers');
    const foldersList = await presetsFoldersListOperation.execute(snapshot, { category: 'border' }, mockContext);
    expect(foldersList.folders).toHaveLength(1);

    // 2. Create compound border preset
    const borderRes = await presetsSetOperation.execute(
      snapshot,
      {
        category: 'border',
        name: 'subtle',
        values: {
          width: '1px',
          style: 'solid',
          color: '#e5e7eb',
        },
        folderId: folderRes.folder.id,
      },
      mockContext,
    );
    applyChanges(mutableFiles, borderRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    expect(snapshot.files.get('app/globals.css')).toContain('--border-subtle-width: 1px;');
    expect(snapshot.files.get('app/globals.css')).toContain('--border-subtle-style: solid;');
    expect(snapshot.files.get('app/globals.css')).toContain('--border-subtle-color: #e5e7eb;');

    // 3. List border presets
    const listBorder = await presetsListOperation.execute(snapshot, { category: 'border' }, mockContext);
    expect(listBorder.presets).toHaveLength(1);
    expect(listBorder.presets[0].name).toBe('subtle');
    expect(listBorder.presets[0].flavor).toBe('solid');

    // 4. Apply preset to a JSX node
    const applyRes = await presetsApplyOperation.execute(
      snapshot,
      {
        category: 'border',
        name: 'subtle',
        targetFile: 'app/page.tsx',
        nodeId: 'card-root',
      },
      mockContext,
    );
    applyChanges(mutableFiles, applyRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    const pageCode = snapshot.files.get('app/page.tsx')!;
    expect(pageCode).toMatch(/borderWidth:\s*['"]var\(--border-subtle-width\)['"]/);
    expect(pageCode).toMatch(/borderStyle:\s*['"]var\(--border-subtle-style\)['"]/);
    expect(pageCode).toMatch(/borderColor:\s*['"]var\(--border-subtle-color\)['"]/);
  });

  it('accepts the category-prefixed preset names returned by presets.list', async () => {
    const snapshot = createMockSnapshot({
      'app/globals.css': `:root {
  --radius-card: 16px;
  --shadow-card: 0 1px 3px rgba(0,0,0,.1);
  --color-brand: #6366f1;
  --border-subtle-width: 1px;
  --border-subtle-style: solid;
  --border-subtle-color: #ddd;
}`,
      'app/page.tsx': `export default function Page() { return <div data-id="card-root" />; }`,
    });

    const cases = [
      { category: 'radius' as const, name: 'radius-card', expected: { borderRadius: 'var(--radius-card)' } },
      { category: 'shadow' as const, name: 'shadow-card', expected: { boxShadow: 'var(--shadow-card)' } },
      { category: 'color' as const, name: 'color-brand', expected: { backgroundColor: 'var(--color-brand)' } },
      { category: 'border' as const, name: 'border-subtle', expected: {
        borderWidth: 'var(--border-subtle-width)',
        borderStyle: 'var(--border-subtle-style)',
        borderColor: 'var(--border-subtle-color)',
      } },
    ];

    for (const item of cases) {
      const result = await presetsApplyOperation.execute(snapshot, {
        category: item.category,
        name: item.name,
        targetFile: 'app/page.tsx',
        nodeId: 'card-root',
      }, mockContext);
      expect(result.appliedStyles).toEqual(item.expected);
    }
  });

  it('handles full typography preset lifecycle: creation, responsive tiers, apply, retag, and detach', async () => {
    const initialFiles = {
      'app/globals.css': `:root {
}\n`,
      'app/page.tsx': `export default function Page() {
  return (
    <div>
      <p data-id="hero-header" style={{ position: 'relative' }}>Original Headline</p>
    </div>
  );
}`,
    };

    let snapshot = createMockSnapshot(initialFiles);
    const mutableFiles = new Map(snapshot.files);

    // 1. Create typography preset with tag and responsive tiers
    const typoSetRes = await typographySetOperation.execute(
      snapshot,
      {
        name: 'display',
        tag: 'h1',
        values: {
          font: "'Anton', sans-serif",
          weight: '900',
          size: '72px',
          'line-height': '1.1',
          'min-default': '1200',
          'min-md': '600',
        },
        responsiveTiers: {
          md: { size: '48px' },
          sm: { size: '36px' },
        },
      },
      mockContext,
    );
    applyChanges(mutableFiles, typoSetRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    const css = snapshot.files.get('app/globals.css')!;
    expect(css).toContain("--typo-display-font: 'Anton', sans-serif;");
    expect(css).toContain('--typo-display-weight: 900;');
    expect(css).toContain('--typo-display-size: 72px;');
    expect(css).toContain('--typo-display-size-md: 48px;');
    expect(css).toContain('--typo-display-size-sm: 36px;');
    expect(css).toContain('--typo-display-tag: h1;');
    // Google font import injected automatically
    expect(css).toContain('@import url(\'https://fonts.googleapis.com/css2?family=Anton');

    // 2. Read preset back
    const getTypo = await typographyGetOperation.execute(snapshot, { name: 'display' }, mockContext);
    expect(getTypo.preset?.name).toBe('display');
    expect(getTypo.preset?.tag).toBe('h1');
    expect(getTypo.preset?.responsiveTiers.md?.size).toBe('48px');

    // 3. Apply preset to <p data-id="hero-header">: retags to <h1> and binds vars and responsive styles
    const applyRes = await typographyApplyOperation.execute(
      snapshot,
      {
        name: 'display',
        targetFile: 'app/page.tsx',
        nodeId: 'hero-header',
        retag: true,
      },
      mockContext,
    );
    applyChanges(mutableFiles, applyRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    const pageCode = snapshot.files.get('app/page.tsx')!;
    expect(pageCode).toContain('<h1 data-id="hero-header"');
    expect(pageCode).toMatch(/fontFamily:\s*['"]var\(--typo-display-font\)['"]/);
    expect(pageCode).toMatch(/fontSize:\s*['"]var\(--typo-display-size\)['"]/);
    expect(pageCode).toMatch(/fontWeight:\s*['"]var\(--typo-display-weight\)['"]/);
    expect(pageCode).toContain('@media (max-width: 1199px)');
    expect(pageCode).toContain('[data-id="hero-header"] { font-size: var(--typo-display-size-md) !important; }');
    expect(pageCode).toMatch(/<style\s+data-id="typography-responsive-hero-header"[^>]*style=\{\{\s*position:\s*'absolute'/);

    const reapplyRes = await typographyApplyOperation.execute(
      snapshot,
      { name: 'display', targetFile: 'app/page.tsx', nodeId: 'hero-header', retag: false },
      mockContext,
    );
    const reappliedCode = reapplyRes.changes[0].content!;
    expect(reappliedCode.match(/<style\b/g)).toHaveLength(1);
    expect(reappliedCode.match(/data-id="typography-responsive-hero-header"/g)).toHaveLength(1);
    applyChanges(mutableFiles, reapplyRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    // 3b. Regression test: legacy style block without data-id correctly migrates without syntax corruption {`{`
    const withLegacyStyle = snapshot.files.get('app/page.tsx')!.replace(
      /<style[^>]*>\{`[\s\S]*?`\}<\/style>/,
      `<style>{\`\n  @media (max-width: 390px) { .custom { color: red; } }\n\`}</style>`,
    );
    mutableFiles.set('app/page.tsx', withLegacyStyle);
    snapshot = { ...snapshot, files: mutableFiles };

    const legacyMigrateRes = await typographyApplyOperation.execute(
      snapshot,
      { name: 'display', targetFile: 'app/page.tsx', nodeId: 'hero-header', retag: false },
      mockContext,
    );
    const migratedCode = legacyMigrateRes.changes[0].content!;
    expect(migratedCode).not.toContain('{`{`');
    expect(migratedCode).toContain('.custom { color: red; }');
    expect(migratedCode).toContain('[data-id="hero-header"] { font-size: var(--typo-display-size-md) !important; }');
    applyChanges(mutableFiles, legacyMigrateRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    // 4. Detach preset: bakes literal token values into inline style and removes preset vars
    const detachRes = await typographyDetachOperation.execute(
      snapshot,
      {
        targetFile: 'app/page.tsx',
        nodeId: 'hero-header',
      },
      mockContext,
    );
    applyChanges(mutableFiles, detachRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    const detachedCode = snapshot.files.get('app/page.tsx')!;
    expect(detachedCode).toMatch(/fontFamily:\s*['"]'Anton',\s*sans-serif['"]/);
    expect(detachedCode).toMatch(/fontSize:\s*['"]72px['"]/);
    expect(detachedCode).toMatch(/fontWeight:\s*['"]900['"]/);
    expect(detachedCode).not.toContain("var(--typo-display-font)");

    // 5. Safe removal
    const removeRes = await typographyRemoveOperation.execute(
      snapshot,
      {
        name: 'display',
        force: true,
      },
      mockContext,
    );
    applyChanges(mutableFiles, removeRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    expect(snapshot.files.get('app/globals.css')).not.toContain('--typo-display-font');
    expect(removeRes.removedTokens).toContain('typo-display-size-md');
    expect(removeRes.removedTokens).not.toContain('typo-display-line-height-md');
    expect(removeRes.removedTokens).not.toContain('typo-display-stroke-width');
  });

  it('lists only compound typography presets and ignores unsupported one-property tokens', async () => {
    const snapshot = createMockSnapshot({
      'app/globals.css': `:root {
  --typo-body-font: 'Inter', sans-serif;
  --typo-body-size: 16px;
  --typo-body-weight: 400;
  --typo-studio-display-fontFamily: 'Inter', sans-serif;
  --typo-studio-display-fontSize: 12vw;
  --typo-studio-body-letterSpacing: -0.02em;
}
`,
    });

    const result = await typographyListOperation.execute(snapshot, {}, mockContext);

    expect(result.presets.map((preset) => preset.name)).toEqual(['body']);
    expect(result.presets[0].values).toMatchObject({
      font: "'Inter', sans-serif",
      size: '16px',
      weight: '400',
    });
  });

  it('supports Google font catalog, verified weight imports, workspace font-face, and layout Next.js font codegen', async () => {
    const initialFiles = {
      'app/globals.css': `:root {\n  --color-bg: #fff;\n}\nbody { font-family: 'Playfair Display', serif; }\n`,
      'app/layout.tsx': `export const metadata = { title: 'Test App' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}`,
    };

    let snapshot = createMockSnapshot(initialFiles);
    const mutableFiles = new Map(snapshot.files);

    // 1. Query font catalog
    const catalogRes = await fontsCatalogOperation.execute(
      snapshot,
      {
        query: 'Inter',
        category: 'sans-serif',
      },
      mockContext,
    );
    expect(catalogRes.fonts.length).toBeGreaterThan(0);
    expect(catalogRes.fonts[0].family).toBe('Inter');
    expect(catalogRes.fonts[0].variants).toContain('regular');

    // 2. Import Google font with weights
    const importRes = await fontsImportOperation.execute(
      snapshot,
      {
        family: 'Playfair Display',
        weights: ['400', '700', '300'], // '300' is not supported by Playfair Display in catalog
      },
      mockContext,
    );
    applyChanges(mutableFiles, importRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    expect(importRes.importedWeights).toEqual(['400', '700']);
    let css = snapshot.files.get('app/globals.css')!;
    expect(css).toContain('@import url(\'https://fonts.googleapis.com/css2?family=Playfair+Display:wght@400;700&display=swap\');');

    // 3. Add custom workspace font face with variable range and unicode-range
    const wsAddRes = await fontsWorkspaceAddOperation.execute(
      snapshot,
      {
        family: 'Acme Variable Sans',
        url: 'https://assets.revyme.app/fonts/acme-var.woff2',
        weight: 400,
        style: 'normal',
        ext: 'woff2',
        weightRange: { min: 100, max: 900 },
        unicodeRange: 'U+0000-00FF, U+0131, U+0152-0153',
      },
      mockContext,
    );
    applyChanges(mutableFiles, wsAddRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    css = snapshot.files.get('app/globals.css')!;
    expect(css).toContain("@font-face {\n  font-family: 'Acme Variable Sans';");
    expect(css).toContain("url('https://assets.revyme.app/fonts/acme-var.woff2') format('woff2');");
    expect(css).toContain('font-weight: 100 900;');
    expect(css).toContain('unicode-range: U+0000-00FF, U+0131, U+0152-0153;');

    // 4. Preload audit
    const preloadRes = await fontsPreloadOperation.execute(snapshot, {}, mockContext);
    const playfairDecl = preloadRes.declarations.find((d) => d.family === 'Playfair Display');
    expect(playfairDecl?.isGoogleImport).toBe(true);

    // 5. Transform layout with Next.js zero-latency font loaders
    const transformRes = await fontsTransformNextFontOperation.execute(
      snapshot,
      {
        layoutFile: 'app/layout.tsx',
        globalsFile: 'app/globals.css',
      },
      mockContext,
    );
    applyChanges(mutableFiles, transformRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    const layoutCode = snapshot.files.get('app/layout.tsx')!;
    expect(layoutCode).toContain("import { Playfair_Display } from 'next/font/google';");
    expect(layoutCode).toContain("const playfairDisplay = Playfair_Display({");
    expect(layoutCode).toContain("variable: '--font-playfair-display'");
    expect(layoutCode).toContain("${playfairDisplay.variable}");
    expect(transformRes.changes.map((change) => change.path)).toContain('app/globals.css');
    expect(snapshot.files.get('app/globals.css')).not.toContain('fonts.googleapis.com/css2?family=Playfair+Display');
    expect(snapshot.files.get('app/globals.css')).toContain("font-family: var(--font-playfair-display), 'Playfair Display', serif;");

    // 6. Remove workspace custom font
    const wsRemoveRes = await fontsWorkspaceRemoveOperation.execute(
      snapshot,
      {
        families: ['Acme Variable Sans'],
      },
      mockContext,
    );
    applyChanges(mutableFiles, wsRemoveRes.changes);
    snapshot = { ...snapshot, files: mutableFiles };

    expect(snapshot.files.get('app/globals.css')).not.toContain('Acme Variable Sans');
  });
});

// ─── Re-theming the starter design system in one call ─────────────────────────
describe('T08: tokens.batchSet and typography.batchUpdate (atomic re-theming)', () => {
  /** A project as "New website" seeds it — the full responsive design system. */
  const starterSnapshot = () => createMockSnapshot({ 'app/globals.css': createEmptyProject().get('app/globals.css')! });
  const tokenValue = (css: string, name: string) => parsePresetTokens(css).find((token) => token.name === name)?.value;

  describe('tokens.batchSet', () => {
    it('is registered with its aliases', () => {
      expect(defaultRegistry.get('tokens.batchSet')?.name).toBe('tokens.batchSet');
      expect(defaultRegistry.get('tokens.batch_set')?.name).toBe('tokens.batchSet');
      expect(defaultRegistry.get('tokens.setBatch')?.name).toBe('tokens.batchSet');
    });

    it('validates names with the tokens.set rule', () => {
      expect(tokensBatchSetOperation.inputSchema.safeParse({ tokens: [{ name: 'spacing-Page Gutter', value: '16px' }] }).success).toBe(false);
      expect(tokensBatchSetOperation.inputSchema.safeParse({ tokens: [{ name: 'space-page-gutter', value: '16px' }] }).success).toBe(true);
      expect(tokensBatchSetOperation.inputSchema.safeParse({ tokens: [] }).success).toBe(false);
    });

    it('updates, creates and deletes tokens with their dark values as ONE change', async () => {
      const snapshot = starterSnapshot();
      const before = snapshot.files.get('app/globals.css')!;

      const result = await tokensBatchSetOperation.execute(snapshot, {
        tokens: [
          { name: '--color-brand', value: '#0ea5e9', darkValue: '#7dd3fc' },
          { name: 'color-warning', value: '#f59e0b', category: 'color' },
          { name: 'space-4', value: '32px' },
          { name: 'space-hero', value: '64px 32px' },
          { name: 'radius-pill', value: '' },
          { name: 'color-text-light', value: '', darkValue: '' },
        ],
      }, mockContext);

      expect(result.changes).toHaveLength(1);
      const css = result.changes[0].content!;
      expect(result.changes[0].path).toBe('app/globals.css');

      // Updated in :root, dark value in :root.dark.
      expect(css).toContain('--color-brand: #0ea5e9;');
      expect(css).not.toContain('--color-brand: #4f46e5;');
      expect(css).toContain('--color-brand: #7dd3fc;');
      // Created in its category group.
      expect(css).toContain('/* Colors */');
      expect(css.indexOf('--color-warning: #f59e0b;')).toBeGreaterThan(css.indexOf('/* Colors */'));
      expect(css.indexOf('--color-warning: #f59e0b;')).toBeLessThan(css.indexOf('/* Typography */'));
      expect(css).toContain('--space-hero: 64px 32px;');
      expect(tokenValue(css, 'space-hero')).toBe('64px 32px');
      // Deleted everywhere.
      expect(css).not.toContain('--radius-pill:');
      expect(css).not.toContain('--color-text-light:');

      // Everything the batch did not name is untouched — the responsive levels included.
      expect(tokenValue(css, 'space-4-md')).toBe('22px');
      expect(tokenValue(css, 'typo-h1-size-sm')).toBe('44px');
      expect(tokenValue(css, 'color-surface-2')).toBe('#f4f4f5');
      expect(result.tokens).toEqual([
        { name: 'color-brand', value: '#0ea5e9', category: 'color', darkValue: '#7dd3fc' },
        { name: 'color-warning', value: '#f59e0b', category: 'color', darkValue: null },
        { name: 'space-4', value: '32px', category: 'spacing', darkValue: null },
        { name: 'space-hero', value: '64px 32px', category: 'spacing', darkValue: null },
        { name: 'radius-pill', value: null, category: null, darkValue: null },
        { name: 'color-text-light', value: null, category: null, darkValue: null },
      ]);

      // The snapshot is never mutated: the caller applies the one change.
      expect(snapshot.files.get('app/globals.css')).toBe(before);
    });

    it('rejects a non-px spacing value atomically — nothing is written', async () => {
      const snapshot = starterSnapshot();
      const before = snapshot.files.get('app/globals.css')!;

      await expect(tokensBatchSetOperation.execute(snapshot, {
        tokens: [
          { name: 'color-brand', value: '#0ea5e9' },
          { name: 'space-4', value: '1.5rem' },
        ],
      }, mockContext)).rejects.toThrow(/INVALID_DIMENSION_TOKEN: --space-4: .*pixels/);

      // The valid entry before the bad one did not leak out either.
      expect(snapshot.files.get('app/globals.css')).toBe(before);
      expect(before).toContain('--color-brand: #4f46e5;');

      await expect(tokensBatchSetOperation.execute(snapshot, {
        tokens: [{ name: 'radius-card', value: '50%' }],
      }, mockContext)).rejects.toThrow(/INVALID_DIMENSION_TOKEN/);
    });

    it('rejects a duplicated name and a value that would break the sheet', async () => {
      const snapshot = starterSnapshot();
      await expect(tokensBatchSetOperation.execute(snapshot, {
        tokens: [{ name: 'color-brand', value: '#0ea5e9' }, { name: '--color-brand', value: '#f00' }],
      }, mockContext)).rejects.toThrow(/DUPLICATE_TOKEN/);
      await expect(tokensBatchSetOperation.execute(snapshot, {
        tokens: [{ name: 'color-brand', value: '#0ea5e9; }' }],
      }, mockContext)).rejects.toThrow(/INVALID_TOKEN_VALUE/);
    });
  });

  describe('typography.batchUpdate', () => {
    it('is registered, with designSystem.update as its alias', () => {
      expect(defaultRegistry.get('typography.batchUpdate')?.name).toBe('typography.batchUpdate');
      expect(defaultRegistry.get('typography.batch_update')?.name).toBe('typography.batchUpdate');
      expect(defaultRegistry.get('designSystem.update')?.name).toBe('typography.batchUpdate');
    });

    it('changes fonts, colors and the whole size scale of every preset in ONE write, keeping -md / -sm', async () => {
      const snapshot = starterSnapshot();
      const before = parsePresetTokens(snapshot.files.get('app/globals.css')!);
      const sizeTokens = (tokens: ReturnType<typeof parsePresetTokens>) => tokens.filter((token) => /^typo-(?:display|h[1-6]|text-large|body|text-small)-size(?:-md|-sm)?$/.test(token.name));
      const sizeTokensBefore = sizeTokens(before).length;
      expect(sizeTokensBefore).toBe(30);

      const result = await typographyBatchUpdateOperation.execute(snapshot, {
        displayFont: 'Playfair Display',
        bodyFont: 'Georgia, serif',
        color: '#0f172a',
        darkColor: '#f8fafc',
        scale: 0.5,
      }, mockContext);

      expect(result.changes).toHaveLength(1);
      const css = result.changes[0].content!;
      const presets = new Map(groupTypographyPresets(parsePresetTokens(css)).map((preset) => [preset.name, preset]));

      // display and h1–h6 take the display font; the text presets take the body font.
      expect(presets.get('display')!.values.font).toBe("'Playfair Display', sans-serif");
      expect(presets.get('h4')!.values.font).toBe("'Playfair Display', sans-serif");
      expect(presets.get('body')!.values.font).toBe('Georgia, serif');
      expect(presets.get('text-small')!.values.font).toBe('Georgia, serif');
      // Every preset is recolored, in light and in dark.
      for (const name of ['display', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'text-large', 'body', 'text-small']) {
        expect(presets.get(name)!.values.color, name).toBe('#0f172a');
        expect(css).toContain(`--typo-${name}-color: #f8fafc;`);
      }
      // The scale multiplies every px size level — base, tablet and mobile alike — rounded to one decimal.
      expect(presets.get('h1')!.responsiveTiers.md?.size).toBe('30px');
      expect(presets.get('h1')!.responsiveTiers.sm?.size).toBe('22px');
      expect(presets.get('h1')!.values.size).toBe('38px');
      expect(presets.get('display')!.values.size).toBe('52px');
      expect(presets.get('text-small')!.values.size).toBe('8px');
      // No level was deleted, none was added.
      expect(sizeTokens(parsePresetTokens(css))).toHaveLength(sizeTokensBefore);
      // Untouched properties keep their values.
      expect(presets.get('h1')!.values['line-height']).toBe('1.05');
      expect(presets.get('h1')!.values['line-height-md']).toBe('1.05');
      expect(presets.get('body')!.values.weight).toBe('400');
      expect(presets.get('h1')!.values['min-md']).toBe('810');
      // The Google font is imported once, ahead of every other rule.
      expect(css).toContain("@import url('https://fonts.googleapis.com/css2?family=Playfair+Display");
      expect(css.indexOf('@import')).toBeLessThan(css.indexOf(':root'));
      // The responsive block and the rest of the system are still there.
      expect(css).toContain('@media (max-width: 1199px)');
      expect(tokenValue(css, 'space-section-medium-md')).toBe('88px');

      // Every existing preset changed — the legacy `heading` alias included.
      expect(result.updated.map((item) => item.name)).toEqual(['display', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'text-large', 'body', 'text-small', 'heading']);
      expect(result.updated[0].suffixes).toEqual(['font', 'color', 'size', 'size-md', 'size-sm']);
      expect(result.unscaled).toEqual([]);
    });

    it('limits itself to the named presets and never goes below 8px', async () => {
      const snapshot = starterSnapshot();

      const result = await typographyBatchUpdateOperation.execute(snapshot, { names: ['typo-text-small', 'h6'], weight: 700 }, mockContext);
      const css = result.changes[0].content!;
      expect(result.updated.map((item) => item.name)).toEqual(['h6', 'text-small']);
      expect(css).toContain('--typo-h6-weight: 700;');
      expect(css).toContain('--typo-text-small-weight: 700;');
      expect(css).toContain('--typo-body-weight: 400;');

      const shrunk = await typographyBatchUpdateOperation.execute(snapshot, { scale: 0.1 }, mockContext);
      const shrunkCss = shrunk.changes[0].content!;
      expect(tokenValue(shrunkCss, 'typo-text-small-size-sm')).toBe('8px');
      expect(tokenValue(shrunkCss, 'typo-display-size')).toBe('10.4px');
    });

    it('rejects an unknown preset, a no-op call and a bad scale without writing', async () => {
      const snapshot = starterSnapshot();
      await expect(typographyBatchUpdateOperation.execute(snapshot, { names: ['headline'], weight: 700 }, mockContext)).rejects.toThrow(/PRESET_NOT_FOUND: "headline"/);
      await expect(typographyBatchUpdateOperation.execute(snapshot, { names: ['h1'] }, mockContext)).rejects.toThrow(/NO_CHANGES/);
      expect(typographyBatchUpdateOperation.inputSchema.safeParse({ scale: 0 }).success).toBe(false);
      expect(typographyBatchUpdateOperation.inputSchema.safeParse({ scale: -1 }).success).toBe(false);
    });

    it('leaves a size it cannot multiply alone and reports it', async () => {
      const snapshot = starterSnapshot();
      const fluid = snapshot.files.get('app/globals.css')!.replace('--typo-h1-size: 76px;', '--typo-h1-size: clamp(32px, 8vw, 96px);');
      const result = await typographyBatchUpdateOperation.execute({ ...snapshot, files: new Map([['app/globals.css', fluid]]) }, { scale: 2 }, mockContext);

      const css = result.changes[0].content!;
      expect(css).toContain('--typo-h1-size: clamp(32px, 8vw, 96px);');
      expect(tokenValue(css, 'typo-h1-size-md')).toBe('120px');
      expect(result.unscaled).toEqual(['typo-h1-size']);
    });
  });
});
