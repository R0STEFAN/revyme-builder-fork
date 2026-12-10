import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, renderHook, act } from '@testing-library/react';
import React from 'react';
import { atom, getDefaultStore, Provider, type WritableAtom } from 'jotai';
import type { PresetToken } from '@/shared/types';
import { selectedIdsAtom, isComponentFileAtom, stableCodeAtom, nodesAtom } from '@/code/stores/store';
import { presetTokensAtom } from '@/code/stores/preset-store';
import { syncViewportWidths } from '@/code/stores/viewport-store';
import { queueMutation } from '@/code/mutation/mutation-queue';
import { componentEditorFileAtom } from '@/code/stores/component-editor-store';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { codeComponentInspectContextAtom, isVisualCodeComponentModeAtom } from '@/code/stores/code-component-inspect-store';
import { projectFS, projectVersionAtom } from '@/code/project/project-fs';
import { styleTargetAtom } from '@/code/stores/style-target-store';
import { setActiveBridge, type CanvasBridge } from '@/canvas/canvas-bridge';
import ControlLabel from './ControlLabel';

const controlLabelTestMocks = vi.hoisted(() => ({ menuContext: null as any }));

const mockControl = {
  nodeId: 'test-node',
  node: {
    id: 'test-node',
    type: 'div',
    name: 'Test',
    parentId: null,
    children: [],
    styles: {} as Record<string, string>,
    conditionalStyles: null,
    attrs: {},
    textContent: '',
    hasMixedContent: false,
    order: 0,
    isCanvasNode: false,
    componentFile: null,
  } as any,
  styles: {} as Record<string, string>,
  vpId: 'desktop',
  isReplica: false,
  vpWidth: 1440,
  hasOverride: () => false,
  getValueSource: () => ({ source: 'inline' as const, ref: null }),
  createVariable: vi.fn(),
  removeVariable: vi.fn(),
  updateStyle: vi.fn(),
  updateStyleLive: vi.fn(),
  updateMultipleStyles: vi.fn(),
  cmsBinding: null,
  dynamicStyleKeys: undefined as Record<string, string> | undefined,
};

vi.mock('./ControlProvider', () => ({
  useControl: () => mockControl,
}));

vi.mock('@/code/stores/store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/code/stores/store')>();
  return {
    ...actual,
    isComponentFileAtom: atom(false),
    variableModalRequestAtom: atom(null),
    canvasInteractingAtom: atom(false),
    copiedStyleAtom: atom(null),
  };
});

vi.mock('./LocaleBoundPill', () => ({
  useLocaleStyleState: () => ({ hasBandRules: false }),
  localeScopeOf: () => 'page',
}));

vi.mock('@/code/stores/locale-store', () => ({
  activeLocaleAtom: atom('en'),
  isDefaultLocaleAtom: atom(true),
  localeOverridesAtom: atom(new Map()),
  i18nConfigAtom: atom({ locales: ['en'] }),
}));

vi.mock('@/code/project/active-file-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/code/project/active-file-store')>();
  return {
    ...actual,
    isTemplateFilePath: () => false,
  };
});

vi.mock('@/code/stores/preset-store', () => ({
  presetTokensAtom: atom([]),
}));

vi.mock('@/code/mutation/mutation-queue', () => ({
  queueMutation: vi.fn(),
  flushNow: vi.fn(),
}));

vi.mock('@/code/stores/page-variables-store', () => ({
  pageVariablesAtom: atom([]),
}));

vi.mock('@/code/project/project-fs', () => ({
  projectFS: { readFile: () => '', listFiles: () => [], exists: () => false },
  projectVersionAtom: atom(1),
}));

vi.mock('./control-menu-items', () => ({
  getAllMenuItems: (ctx: unknown) => { controlLabelTestMocks.menuContext = ctx; return []; },
}));

describe('ControlLabel — style modified visual indicator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    controlLabelTestMocks.menuContext = null;
    const store = getDefaultStore();
    store.set(selectedIdsAtom, ['test-node', 'second-node']);
    store.set(isComponentFileAtom as unknown as WritableAtom<boolean, [boolean], unknown>, false);
    store.set(presetTokensAtom as unknown as WritableAtom<PresetToken[], [PresetToken[]], unknown>, []);
    syncViewportWidths({ desktop: 1440, tablet: 920, mobile: 420 });
    mockControl.styles = {};
    mockControl.node.styles = {};
    mockControl.dynamicStyleKeys = undefined;
    mockControl.node.dynamicStyleKeys = undefined;
    getDefaultStore().set(componentEditorFileAtom, null);
    getDefaultStore().set(codeComponentInspectContextAtom, null);
    getDefaultStore().set(activeFilePathAtom as unknown as WritableAtom<string, [string], unknown>, 'app/page.tsx');
  });

  it('renders with secondary gray text when style is default or unset', () => {
    render(<ControlLabel label="Padding" property="padding" />);
    const labelSpan = screen.getByText('Padding');
    expect(labelSpan.className).toContain('text-[var(--text-secondary)]');
    expect(labelSpan.className).not.toContain('text-[var(--accent-modified');
  });

  it('renders with builder accent color text when style is modified', () => {
    mockControl.styles = { padding: '16px' };
    mockControl.node.styles = { padding: '16px' };

    render(<ControlLabel label="Padding" property="padding" />);
    const labelSpan = screen.getByText('Padding');
    expect(labelSpan.className).toContain('text-[var(--accent-modified,var(--accent-text))]');
  });

  it('renders with builder accent color when individual longhand is set (e.g. marginTop)', () => {
    mockControl.styles = { marginTop: '20px' };
    mockControl.node.styles = { marginTop: '20px' };

    render(<ControlLabel label="Margin" property="margin" />);
    const labelSpan = screen.getByText('Margin');
    expect(labelSpan.className).toContain('text-[var(--accent-modified,var(--accent-text))]');
  });

  it('renders with builder accent color in plain mode when modified', () => {
    mockControl.styles = { borderRadius: '8px' };
    mockControl.node.styles = { borderRadius: '8px' };

    render(<ControlLabel label="Radius" property="borderRadius" plain />);
    const labelSpan = screen.getByText('Radius');
    expect(labelSpan.className).toContain('text-[var(--accent-modified,var(--accent-text))]');
  });

  it('keeps secondary gray in plain mode when style is default (0px)', () => {
    mockControl.styles = { borderRadius: '0px' };
    mockControl.node.styles = { borderRadius: '0px' };

    render(<ControlLabel label="Radius" property="borderRadius" plain />);
    const labelSpan = screen.getByText('Radius');
    expect(labelSpan.className).toContain('text-[var(--text-secondary)]');
    expect(labelSpan.className).not.toContain('text-[var(--accent-modified');
  });

  it('renders Fill with accent color when a custom background color is set', () => {
    mockControl.styles = { backgroundColor: '#3b82f6' };
    mockControl.node.styles = { backgroundColor: '#3b82f6' };

    render(<ControlLabel label="Fill" property="backgroundColor" />);
    const labelSpan = screen.getByText('Fill');
    expect(labelSpan.className).toContain('text-[var(--accent-modified,var(--accent-text))]');
  });

  it('renders Fill with secondary gray when background is transparent or unset', () => {
    mockControl.styles = { backgroundColor: 'transparent' };
    mockControl.node.styles = { backgroundColor: 'transparent' };

    render(<ControlLabel label="Fill" property="backgroundColor" />);
    const labelSpan = screen.getByText('Fill');
    expect(labelSpan.className).toContain('text-[var(--text-secondary)]');
  });

  it('applies responsive dimension values only to the selected property on every selected page node', () => {
    const tokens = [
      { name: 'space-card', value: '16px', category: 'spacing' as const },
      { name: 'space-card-md', value: '12px', category: 'spacing' as const },
      { name: 'space-card-sm', value: '8px', category: 'spacing' as const },
    ];
    getDefaultStore().set(presetTokensAtom as unknown as WritableAtom<PresetToken[], [PresetToken[]], unknown>, tokens);
    mockControl.styles = { padding: '16px', color: '#000', marginTop: '24px' };
    mockControl.node.styles = mockControl.styles;

    render(<ControlLabel label="Padding" property="padding" />);
    const ctx = controlLabelTestMocks.menuContext;
    ctx.applyDimensionPreset({
      name: 'card', label: 'Card', category: 'spacing', tokens,
      base: tokens[0], md: tokens[1], sm: tokens[2],
    }, 'padding');

    const mutations = vi.mocked(queueMutation).mock.calls.map(([mutation]) => mutation);
    expect(mutations).toHaveLength(6);
    expect(mutations.filter((mutation) => mutation.type === 'updateStyles')).toEqual([
      { type: 'updateStyles', nodeId: 'test-node', styles: { padding: 'var(--space-card)' } },
      { type: 'updateStyles', nodeId: 'second-node', styles: { padding: 'var(--space-card)' } },
    ]);
    expect(mutations.filter((mutation) => mutation.type === 'updateContainerStyle')).toEqual([
      { type: 'updateContainerStyle', nodeId: 'test-node', maxWidth: 920, styles: { padding: 'var(--space-card-md, var(--space-card))' } },
      { type: 'updateContainerStyle', nodeId: 'second-node', maxWidth: 920, styles: { padding: 'var(--space-card-md, var(--space-card))' } },
      { type: 'updateContainerStyle', nodeId: 'test-node', maxWidth: 420, styles: { padding: 'var(--space-card-sm, var(--space-card))' } },
      { type: 'updateContainerStyle', nodeId: 'second-node', maxWidth: 420, styles: { padding: 'var(--space-card-sm, var(--space-card))' } },
    ]);
  });

  it('removes dimension token refs by resolving only the selected property at each configured band', () => {
    const tokens = [
      { name: 'space-card', value: '16px', category: 'spacing' as const },
      { name: 'space-card-md', value: '12px', category: 'spacing' as const },
      { name: 'space-card-sm', value: '8px', category: 'spacing' as const },
    ];
    getDefaultStore().set(presetTokensAtom as unknown as WritableAtom<PresetToken[], [PresetToken[]], unknown>, tokens);
    mockControl.styles = { padding: 'var(--space-card)', color: '#000' };
    mockControl.node.styles = mockControl.styles;

    render(<ControlLabel label="Padding" property="padding" />);
    controlLabelTestMocks.menuContext.removeDimensionPreset('padding');

    const mutations = vi.mocked(queueMutation).mock.calls.map(([mutation]) => mutation);
    expect(mutations).toEqual([
      { type: 'updateStyles', nodeId: 'test-node', styles: { padding: '16px' } },
      { type: 'updateStyles', nodeId: 'second-node', styles: { padding: '16px' } },
      { type: 'updateContainerStyle', nodeId: 'test-node', maxWidth: 920, styles: { padding: '12px' } },
      { type: 'updateContainerStyle', nodeId: 'second-node', maxWidth: 920, styles: { padding: '12px' } },
      { type: 'updateContainerStyle', nodeId: 'test-node', maxWidth: 420, styles: { padding: '8px' } },
      { type: 'updateContainerStyle', nodeId: 'second-node', maxWidth: 420, styles: { padding: '8px' } },
    ]);
  });

  it('keeps component-file preset application on the existing component-aware style route', () => {
    const tokens = [{ name: 'space-card', value: '16px', category: 'spacing' as const }];
    getDefaultStore().set(presetTokensAtom as unknown as WritableAtom<PresetToken[], [PresetToken[]], unknown>, tokens);
    getDefaultStore().set(isComponentFileAtom as unknown as WritableAtom<boolean, [boolean], unknown>, true);
    render(<ControlLabel label="Padding" property="padding" />);

    controlLabelTestMocks.menuContext.applyDimensionPreset({
      name: 'card', label: 'Card', category: 'spacing', tokens, base: tokens[0],
    }, 'padding');

    expect(mockControl.updateStyle).toHaveBeenCalledWith('padding', 'var(--space-card)');
    expect(queueMutation).not.toHaveBeenCalled();
  });

  it('renders a Dynamic ⚡ badge with raw expression tooltip and opens componentEditorFileAtom on click', () => {
    const store = getDefaultStore();
    store.set(activeFilePathAtom as unknown as WritableAtom<string, [string], unknown>, 'components/Gallery.tsx');
    mockControl.dynamicStyleKeys = { opacity: 'active ? 1 : 0.5' };

    render(<ControlLabel label="Opacity" property="opacity" />);

    const badge = document.querySelector('[data-dynamic-style="true"]') as HTMLElement | null;
    expect(badge).toBeTruthy();
    expect(badge?.getAttribute('title')).toContain('active ? 1 : 0.5');

    fireEvent.click(badge!);
    expect(store.get(componentEditorFileAtom)).toBe('components/Gallery.tsx');
  });
});

describe('ControlProvider — Visual Code Component dynamic style guard, live styles, and CMS rebind', () => {
  it('filters dynamicStyleKeys on updateStyle, routes live patches via bridge, and dispatches rebindCodeComponentCmsField', async () => {
    const actual = await vi.importActual<typeof import('./ControlProvider')>('./ControlProvider');
    const store = getDefaultStore();
    const codeCompSource = `/** @controls { "title": { "type": "text", "default": "Works" } } */
import React, { useState } from 'react';
import works from '@/cms/works.json';

export default function Gallery({ title = 'Works' }) {
  const [active, setActive] = useState(0);
  return (
    <section style={{ padding: '24px', opacity: active === 0 ? 1 : 0.5 }}>
      <div className="list">
        {works.map((item) => (
          <article key={item.id}>
            <h3 style={{ color: item.accent }}>{item.title}</h3>
          </article>
        ))}
      </div>
    </section>
  );
}
`;
    const bridgeStub: Partial<CanvasBridge> = {
      patchCodeComponentLiveStyles: vi.fn(),
      clearCodeComponentLiveStyles: vi.fn(),
      patchStyles: vi.fn(),
      setAttribute: vi.fn(),
      setLiveSelectorCSS: vi.fn(),
    };
    setActiveBridge(bridgeStub as CanvasBridge);

    store.set(activeFilePathAtom as unknown as WritableAtom<string, [string], unknown>, 'components/Gallery.tsx');
    store.set(codeComponentInspectContextAtom, {
      filePath: 'components/Gallery.tsx',
      editability: {
        level: 2,
        reason: 'ok',
        editableElementCount: 4,
        hasCssClasses: false,
        hasCmsBindings: true,
        supportsStructuralReorder: true,
      },
      previewProps: {},
      artboardWidth: 1200,
      artboardHeight: 'auto',
      interactionMode: 'select',
      activeCloneIndex: 0,
      remountNonce: 0,
    });
    store.set(styleTargetAtom, { kind: 'inline' });
    vi.spyOn(projectFS, 'listFiles').mockImplementation((prefix?: string) => {
      if (prefix === 'cms/') return ['cms/works.schema.json'];
      return ['cms/works.schema.json', 'components/Gallery.tsx'];
    });
    vi.spyOn(projectFS, 'readFile').mockImplementation((path: string) => {
      if (path === 'components/Gallery.tsx') return codeCompSource;
      if (path === 'cms/works.schema.json') {
        return JSON.stringify({
          slug: 'works',
          name: 'Works',
          fields: [
            { id: 'title', name: 'Title', type: 'text' },
            { id: 'subtitle', name: 'Subtitle', type: 'text' },
            { id: 'accent', name: 'Accent', type: 'color' },
            { id: 'bg', name: 'Background', type: 'color' },
          ],
        });
      }
      return '';
    });
    store.set(projectVersionAtom as unknown as WritableAtom<number, [number], unknown>, 2);
    store.set(stableCodeAtom, codeCompSource);
    store.get(nodesAtom);
    store.set(selectedIdsAtom, ['__cc_0']);

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Provider store={store}>
        <actual.ControlProvider>{children}</actual.ControlProvider>
      </Provider>
    );

    const { result } = renderHook(() => actual.useControl(), { wrapper });

    expect(result.current.isVisualCodeComponentMode).toBe(true);
    expect(result.current.dynamicStyleKeys).toMatchObject({ opacity: 'active === 0 ? 1 : 0.5' });

    // Live style patch routes to patchCodeComponentLiveStyles and ignores dynamic keys
    act(() => {
      result.current.updateStyleLive('opacity', '0.1');
      result.current.updateStyleLive('padding', '32px');
    });
    expect(bridgeStub.patchCodeComponentLiveStyles).toHaveBeenCalledTimes(1);
    expect(bridgeStub.patchCodeComponentLiveStyles).toHaveBeenCalledWith('__cc_0', { padding: '32px' });

    // Commit filters dynamicStyleKeys and clears live styles
    vi.mocked(queueMutation).mockClear();
    act(() => {
      result.current.updateMultipleStyles({ padding: '40px', opacity: '0.2' });
    });
    expect(bridgeStub.clearCodeComponentLiveStyles).toHaveBeenCalled();
    expect(queueMutation).toHaveBeenCalledWith({
      type: 'updateStyles',
      nodeId: '__cc_0',
      styles: { padding: '40px' },
    });

    // Dynamic-only write is a no-op
    vi.mocked(queueMutation).mockClear();
    act(() => {
      result.current.updateStyle('opacity', '0.2');
    });
    expect(queueMutation).not.toHaveBeenCalled();

    // Select <h3> (__cc_3) inside .map() and rebind CMS text + style fields
    act(() => {
      store.set(selectedIdsAtom, ['__cc_3']);
    });
    expect(result.current.cmsBinding).not.toBeNull();

    vi.mocked(queueMutation).mockClear();
    act(() => {
      result.current.cmsBinding!.bindToField('textContent', 'subtitle');
    });
    expect(queueMutation).toHaveBeenCalledWith({
      type: 'rebindCodeComponentCmsField',
      nodeId: '__cc_3',
      itemVar: 'item',
      target: { kind: 'text' },
      newFieldId: 'subtitle',
    });

    vi.mocked(queueMutation).mockClear();
    act(() => {
      result.current.cmsBinding!.bindToField('color', 'bg');
    });
    expect(queueMutation).toHaveBeenCalledWith({
      type: 'rebindCodeComponentCmsField',
      nodeId: '__cc_3',
      itemVar: 'item',
      target: { kind: 'style', styleProp: 'color' },
      newFieldId: 'bg',
    });
  });

  it('auto-targets responsive CSS class rules and routes inline breakpoint overrides when activeBreakpointWidth is set', async () => {
    const actual = await vi.importActual<typeof import('./ControlProvider')>('./ControlProvider');
    const { cssRulesVersionAtom } = await import('@/code/stores/css-rules-store');
    const store = getDefaultStore();

    const codeCompSource = `/** @controls { "title": { "type": "text", "default": "Works" } } */
import React from 'react';
export default function InteractiveArchive() {
  return (
    <section data-id="root" style={{ padding: '48px' }}>
      <div className="archive-lightbox-card">Modal</div>
    </section>
  );
}
`;
    const globalsCss = `
.archive-lightbox-card { grid-template-columns: 1fr 1fr; }
@media (max-width: 680px) {
  .archive-lightbox-card { grid-template-columns: 1fr; }
}
`;
    const bridgeStub: Partial<CanvasBridge> = {
      patchCodeComponentLiveStyles: vi.fn(),
      clearCodeComponentLiveStyles: vi.fn(),
      patchStyles: vi.fn(),
      setAttribute: vi.fn(),
      setLiveSelectorCSS: vi.fn(),
    };
    setActiveBridge(bridgeStub as CanvasBridge);

    vi.spyOn(projectFS, 'listFiles').mockImplementation(() => ['app/globals.css', 'components/InteractiveArchive.tsx']);
    vi.spyOn(projectFS, 'readFile').mockImplementation((path: string) => {
      if (path === 'components/InteractiveArchive.tsx') return codeCompSource;
      if (path === 'app/globals.css') return globalsCss;
      return '';
    });

    store.set(activeFilePathAtom as unknown as WritableAtom<string, [string], unknown>, 'components/InteractiveArchive.tsx');
    store.set(codeComponentInspectContextAtom, {
      filePath: 'components/InteractiveArchive.tsx',
      editability: {
        level: 2,
        reason: 'ok',
        editableElementCount: 2,
        hasCssClasses: true,
        hasCmsBindings: false,
        supportsStructuralReorder: true,
      },
      previewProps: {},
      artboardWidth: 680,
      activeBreakpointWidth: 680,
      artboardHeight: 'auto',
      interactionMode: 'select',
      activeCloneIndex: 0,
      remountNonce: 0,
    });
    store.set(styleTargetAtom, { kind: 'inline' });
    store.set(projectVersionAtom as unknown as WritableAtom<number, [number], unknown>, 3);
    store.set(cssRulesVersionAtom as unknown as WritableAtom<number, [number], unknown>, 3);
    store.set(stableCodeAtom, codeCompSource);
    store.get(nodesAtom);

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Provider store={store}>
        <actual.ControlProvider>{children}</actual.ControlProvider>
      </Provider>
    );

    const { result } = renderHook(() => actual.useControl(), { wrapper });

    // Selecting inline root node at bp 680 routes updateStyle to updateContainerStyle(680)
    act(() => {
      store.set(selectedIdsAtom, ['root']);
    });
    vi.mocked(queueMutation).mockClear();
    act(() => {
      result.current.updateStyle('padding', '16px');
    });
    expect(queueMutation).toHaveBeenCalledWith({
      type: 'updateContainerStyle',
      nodeId: 'root',
      maxWidth: 680,
      styles: { padding: '16px' },
    });

    // Selecting node with .archive-lightbox-card auto-targets that class and edits @media (max-width: 680px)
    act(() => {
      store.set(selectedIdsAtom, ['__cc_1']);
    });
    expect(result.current.styleTarget).toEqual({
      kind: 'class',
      classes: ['archive-lightbox-card'],
      filePath: 'app/globals.css',
    });
    expect(result.current.styles.gridTemplateColumns).toBe('1fr');
    expect(result.current.hasOverride('gridTemplateColumns')).toBe(true);

    vi.mocked(queueMutation).mockClear();
    act(() => {
      result.current.updateStyle('gap', '12px');
    });
    expect(queueMutation).toHaveBeenCalledWith({
      type: 'updateClassRule',
      filePath: 'app/globals.css',
      selector: '.archive-lightbox-card',
      vpWidth: 680,
      styles: { gap: '12px' },
    });
  });

  it('resolves parentLayout and parentFlexDirection from parent CSS classes in both inline and class modes', async () => {
    const actual = await vi.importActual<typeof import('./ControlProvider')>('./ControlProvider');
    const { cssRulesVersionAtom } = await import('@/code/stores/css-rules-store');
    const store = getDefaultStore();

    const pageCode = `export default function Home() {
  return (
    <div data-id="div-47" className="tz-grid-12" style={{ marginTop: '112px', alignItems: 'start', position: 'relative' }}>
      <div data-id="div-50" className="tz-col-4" style={{ position: 'relative', display: 'flex', flexDirection: 'column' }}>Child</div>
    </div>
  );
}
`;
    const globalsCss = `
.tz-grid-12 {
  display: grid;
  grid-template-columns: repeat(12, minmax(0, 1fr));
}
.tz-col-4 {
  grid-column: span 4;
}
`;
    vi.spyOn(projectFS, 'listFiles').mockImplementation(() => ['app/globals.css', 'app/page.client.tsx']);
    vi.spyOn(projectFS, 'readFile').mockImplementation((path: string) => {
      if (path === 'app/page.client.tsx') return pageCode;
      if (path === 'app/globals.css') return globalsCss;
      return '';
    });

    store.set(activeFilePathAtom as unknown as WritableAtom<string, [string], unknown>, 'app/page.client.tsx');
    store.set(codeComponentInspectContextAtom, null);
    store.set(styleTargetAtom, { kind: 'inline' });
    store.set(projectVersionAtom as unknown as WritableAtom<number, [number], unknown>, 4);
    store.set(cssRulesVersionAtom as unknown as WritableAtom<number, [number], unknown>, 4);
    store.set(stableCodeAtom, pageCode);
    store.get(nodesAtom);
    store.set(selectedIdsAtom, ['div-50']);

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Provider store={store}>
        <actual.ControlProvider>{children}</actual.ControlProvider>
      </Provider>
    );

    const { result } = renderHook(() => actual.useControl(), { wrapper });

    // Inline mode: parentLayout must still detect grid from parent class .tz-grid-12
    expect(result.current.styleTarget).toEqual({ kind: 'inline' });
    expect(result.current.parentLayout).toBe('grid');

    // Class mode (.tz-col-4): parentLayout remains grid and exposes class gridColumn value
    act(() => {
      result.current.setStyleTarget({
        kind: 'class',
        classes: ['tz-col-4'],
        filePath: 'app/globals.css',
      });
    });
    expect(result.current.parentLayout).toBe('grid');
    expect(result.current.styles.gridColumn).toBe('span 4');
  });
});
