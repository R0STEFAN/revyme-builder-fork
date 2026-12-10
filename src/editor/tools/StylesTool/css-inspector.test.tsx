import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import React from 'react';
import { SelectorBar } from './SelectorBar';
import {
  buildScopedLiveCssRule,
  diffStyleMaps,
  extractExactTargetStyles,
  formatStylesToCssDeclarations,
  parseCssDeclarationsStrict,
} from './css-inspector-utils';
import { getCssAutocompleteSuggestions } from './css-autocomplete';
import type { CssRuleEntry } from '@/code/parsing/css-rules-parser';
import { stableCodeAtom } from '@/code/stores/store';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { styleTargetAtom } from '@/code/stores/style-target-store';
import { setActiveBridge, type CanvasBridge } from '@/canvas/canvas-bridge';
import { resetProjectFS } from '@/code/project/project-fs';

const { queueMutationMock, updateMultipleStylesMock, mockControlState } = vi.hoisted(() => ({
  queueMutationMock: vi.fn(),
  updateMultipleStylesMock: vi.fn(),
  mockControlState: { override: null as Record<string, any> | null },
}));

vi.mock('@/code/mutation/mutation-queue', async (orig) => {
  const actual = await orig<typeof import('@/code/mutation/mutation-queue')>();
  return { ...actual, queueMutation: (...args: any[]) => queueMutationMock(...args) };
});

vi.mock('../../controls/ControlProvider', () => ({
  useControl: () =>
    mockControlState.override ?? {
      nodeId: 'card-1',
      node: {
        id: 'card-1',
        type: 'div',
        name: 'Card',
        className: 'hero-card glass',
        classList: ['hero-card', 'glass'],
        styles: { padding: '24px', borderRadius: '12px' },
        dynamicStyleKeys: { color: 'isActive ? "#fff" : "#999"' },
        children: [],
        parentId: 'root',
      },
      styles: { padding: '24px', borderRadius: '12px' },
      vpId: 'desktop',
      isReplica: false,
      vpWidth: 1280,
      styleTarget: { kind: 'inline' },
      activeSelector: null,
      styleProvenance: {
        padding: { source: 'inline-override', value: '24px' },
        borderRadius: { source: 'target' },
        display: {
          source: 'class',
          selector: '.hero-card',
          filePath: 'app/globals.css',
          classes: ['hero-card'],
        },
      },
      dynamicStyleKeys: { color: 'isActive ? "#fff" : "#999"' },
      isVisualCodeComponentMode: false,
      setStyleTarget: vi.fn(),
      updateMultipleStyles: updateMultipleStylesMock,
    },
}));

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

describe('css-inspector-utils', () => {
  it('formats camelCase styles and custom CSS properties into declarations, omitting empty strings', () => {
    const text = formatStylesToCssDeclarations({
      backgroundColor: '#111',
      paddingTop: '16px',
      '--card-gap': '20px',
      margin: '',
    });
    expect(text).toBe(
      ['background-color: #111;', 'padding-top: 16px;', '--card-gap: 20px;'].join('\n'),
    );
  });

  it('strictly parses valid CSS declarations including comments, parens, and custom properties', () => {
    const res = parseCssDeclarationsStrict(`
      /* spacing */
      padding: 12px 24px !important;
      width: calc(100% - 32px);
      background-image: linear-gradient(180deg, rgba(0,0,0,0.2), transparent);
      --accent-color: #3b82f6
    `);
    expect(res).toEqual({
      ok: true,
      styles: {
        padding: '12px 24px',
        width: 'calc(100% - 32px)',
        backgroundImage: 'linear-gradient(180deg, rgba(0,0,0,0.2), transparent)',
        '--accent-color': '#3b82f6',
      },
    });
  });

  it('reports line-numbered syntax errors cleanly', () => {
    expect(parseCssDeclarationsStrict('.card { color: red; }')).toEqual({
      ok: false,
      errorLine: 1,
      reason: 'Write declarations only (without { } braces)',
    });
    expect(parseCssDeclarationsStrict('padding: 12px\nmargin: 8px;')).toEqual({
      ok: false,
      errorLine: 1,
      reason: 'Missing semicolon (;) at end of declaration',
    });
    expect(parseCssDeclarationsStrict('padding: calc(100% - 10px;')).toEqual({
      ok: false,
      errorLine: 1,
      reason: 'Unclosed parenthesis (',
    });
    expect(parseCssDeclarationsStrict('padding: ;')).toEqual({
      ok: false,
      errorLine: 1,
      reason: 'Missing value for "padding"',
    });
  });

  it('computes update + delete diffs while never deleting or overwriting dynamicStyleKeys', () => {
    const diff = diffStyleMaps(
      { padding: '24px', borderRadius: '12px', color: 'expr-fallback' },
      { padding: '32px', gap: '16px' },
      { color: 'isActive ? "#fff" : "#999"' },
    );
    expect(diff).toEqual({
      padding: '32px',
      gap: '16px',
      borderRadius: '',
    });
    expect(diff).not.toHaveProperty('color');
  });

  it('extracts ONLY exact rule styles for breakpoint class rules without inherited leakage or inline masking', () => {
    const rules: CssRuleEntry[] = [
      {
        key: 'app/globals.css::base::.hero-card',
        source: 'globals',
        selector: '.hero-card',
        baseClasses: ['hero-card'],
        filePath: 'app/globals.css',
        styles: { display: 'flex', padding: '24px', gap: '16px' },
        range: { start: 0, end: 40 },
      },
      {
        key: 'app/globals.css::768::.hero-card',
        source: 'globals',
        selector: '.hero-card',
        baseClasses: ['hero-card'],
        filePath: 'app/globals.css',
        mediaMaxWidth: 768,
        styles: { flexDirection: 'column', gap: '8px' },
        range: { start: 41, end: 90 },
      },
    ];

    const mobileClassStyles = extractExactTargetStyles({
      styleTarget: { kind: 'class', classes: ['hero-card'], filePath: 'app/globals.css' },
      activeSelector: '.hero-card',
      // Cascaded styles would also include display & padding from desktop
      controlStyles: { display: 'flex', padding: '24px', flexDirection: 'column', gap: '8px' },
      cssRulesIndex: rules,
      isReplica: true,
      vpWidth: 768,
    });
    expect(mobileClassStyles).toEqual({ flexDirection: 'column', gap: '8px' });

    const desktopClassStyles = extractExactTargetStyles({
      styleTarget: { kind: 'class', classes: ['hero-card'], filePath: 'app/globals.css' },
      activeSelector: '.hero-card',
      controlStyles: { display: 'flex', padding: '24px', gap: '16px' },
      cssRulesIndex: rules,
      isReplica: false,
      vpWidth: 1280,
    });
    expect(desktopClassStyles).toEqual({ display: 'flex', padding: '24px', gap: '16px' });
  });
});

describe('SelectorBar CSS Inspector Popover integration', () => {
  let bridgeStub: Partial<CanvasBridge>;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as any).ResizeObserver = ResizeObserverMock;
    mockControlState.override = null;
    queueMutationMock.mockReset();
    updateMultipleStylesMock.mockReset();

    bridgeStub = {
      setAttribute: vi.fn(),
      setLiveSelectorCSS: vi.fn(),
      patchStyles: vi.fn(),
      patchCodeComponentLiveStyles: vi.fn(),
    };
    setActiveBridge(bridgeStub as CanvasBridge);

    resetProjectFS(
      new Map([
        ['app/globals.css', '.hero-card { display: flex; padding: 20px; }\n.glass { backdrop-filter: blur(8px); }\n'],
        [
          'app/page.client.tsx',
          `'use client';
export default function Page() {
  return (
    <div data-id="root">
      <div data-id="card-1" className="hero-card glass" style={{ padding: '24px', borderRadius: '12px' }} />
    </div>
  );
}`,
        ],
      ]),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function renderSelectorBar() {
    const store = createStore();
    store.set(activeFilePathAtom, 'app/page.client.tsx');
    store.set(stableCodeAtom, "'use client'; export default function Page() { return <div data-id=\"card-1\" />; }");
    return { store, ...render(<Provider store={store}><SelectorBar /></Provider>) };
  }

  it('opens on { } button click, edits inline CSS with live preview + Apply diff', () => {
    renderSelectorBar();

    const trigger = screen.getByTestId('selector-css-inspector-btn');
    fireEvent.click(trigger);

    const textarea = screen.getByTestId('css-inspector-textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe('padding: 24px;\nborder-radius: 12px;');

    fireEvent.change(textarea, { target: { value: 'padding: 32px;\ngap: 14px;' } });

    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(bridgeStub.patchStyles).toHaveBeenCalledWith(
      'card-1',
      '',
      expect.objectContaining({ padding: '32px', gap: '14px', borderRadius: '' }),
      false,
    );

    const applyBtn = screen.getByTestId('css-inspector-apply-btn');
    fireEvent.click(applyBtn);

    expect(updateMultipleStylesMock).toHaveBeenCalledWith({
      padding: '32px',
      gap: '14px',
      borderRadius: '',
    });
  });

  it('reverts live inline preview changes cleanly on Revert', () => {
    renderSelectorBar();
    fireEvent.click(screen.getByTestId('selector-css-inspector-btn'));

    const textarea = screen.getByTestId('css-inspector-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'padding: 40px;\nopacity: 0.5;' } });

    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(bridgeStub.patchStyles).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('css-inspector-revert-btn'));
    expect(textarea.value).toBe('padding: 24px;\nborder-radius: 12px;');
    expect(bridgeStub.patchStyles).toHaveBeenLastCalledWith(
      'card-1',
      '',
      expect.objectContaining({ padding: '24px', opacity: '' }),
      false,
    );
    expect(updateMultipleStylesMock).not.toHaveBeenCalled();
  });

  it('switches cleanly to a class badge inside the popup and previews class CSS live', () => {
    const setStyleTargetSpy = vi.fn();
    mockControlState.override = {
      nodeId: 'card-1',
      node: {
        id: 'card-1',
        type: 'div',
        name: 'Card',
        className: 'hero-card glass',
        classList: ['hero-card', 'glass'],
        styles: { padding: '24px' },
        children: [],
        parentId: 'root',
      },
      styles: { display: 'flex', padding: '20px' },
      vpId: 'desktop',
      isReplica: false,
      vpWidth: 1280,
      styleTarget: { kind: 'class', classes: ['hero-card'], filePath: 'app/globals.css' },
      activeSelector: '.hero-card',
      styleProvenance: {},
      isVisualCodeComponentMode: false,
      setStyleTarget: setStyleTargetSpy,
      updateMultipleStyles: updateMultipleStylesMock,
    };

    const store = createStore();
    store.set(activeFilePathAtom, 'app/page.client.tsx');
    store.set(styleTargetAtom, { kind: 'class', classes: ['hero-card'], filePath: 'app/globals.css' });

    render(<Provider store={store}><SelectorBar /></Provider>);
    fireEvent.click(screen.getByTestId('selector-css-inspector-btn'));

    const textarea = screen.getByTestId('css-inspector-textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe('display: flex;\npadding: 20px;');

    // Pressing Enter / adding a newline without changing declarations must NOT inject live CSS
    fireEvent.change(textarea, { target: { value: 'display: flex;\npadding: 20px;\n' } });
    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(bridgeStub.setLiveSelectorCSS).not.toHaveBeenCalledWith(
      expect.stringContaining('.hero-card'),
    );

    // Type invalid CSS -> shows error banner, blocks Apply
    fireEvent.change(textarea, { target: { value: 'display: flex\npadding: 20px;' } });
    expect(screen.getByTestId('css-inspector-error').textContent).toContain('Line 1');
    expect((screen.getByTestId('css-inspector-apply-btn') as HTMLButtonElement).disabled).toBe(true);

    // Fix CSS -> previews ONLY changed property scoped to desktop primary viewport
    fireEvent.change(textarea, { target: { value: 'display: grid;\npadding: 20px;' } });
    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(bridgeStub.setLiveSelectorCSS).toHaveBeenCalledWith(
      '@scope ([data-viewport-primary="true"]) { .hero-card { display: grid; } }',
    );

    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    expect(updateMultipleStylesMock).toHaveBeenCalledWith({ display: 'grid' });

    // Switch tab to .glass inside popup
    fireEvent.click(screen.getByTestId('css-inspector-tab-class-glass'));
    expect(setStyleTargetSpy).toHaveBeenCalledWith({
      kind: 'class',
      classes: ['glass'],
      filePath: 'app/globals.css',
    });
  });

  it('scopes tablet replica live class preview to [data-viewport="tablet"] without affecting mobile', () => {
    const tabletCss = buildScopedLiveCssRule({
      styleTarget: { kind: 'class', classes: ['hero-card'], filePath: 'app/globals.css' },
      activeSelector: '.hero-card',
      selectedIds: ['card-1'],
      styles: { gridTemplateColumns: 'repeat(2, 1fr)' },
      isReplica: true,
      vpId: 'tablet',
      vpWidth: 810,
      isVisualCodeComponentMode: false,
      buildInlinePseudoSelector: (id, p) => `[data-id="${id}"]:${p}`,
    });
    expect(tabletCss).toBe(
      '@scope ([data-viewport="tablet"]) { .hero-card { grid-template-columns: repeat(2, 1fr); } }',
    );
  });
});

describe('css-autocomplete', () => {
  it('suggests properties on prefix match, ignores empty lines and comments', () => {
    const props = getCssAutocompleteSuggestions('padding: 12px;\ndis', 'padding: 12px;\ndis'.length);
    expect(props[0]?.label).toBe('display');
    expect(props[0]?.insertText).toBe('display: ');
    expect(props[0]?.triggerValueNext).toBe(true);

    expect(getCssAutocompleteSuggestions('padding: 12px;\n', 'padding: 12px;\n'.length)).toEqual([]);
    expect(getCssAutocompleteSuggestions('/* dis', '/* dis'.length)).toEqual([]);
  });

  it('suggests context-appropriate keyword values and project color tokens, and skips numeric measurements', () => {
    const displayVals = getCssAutocompleteSuggestions('display: ', 'display: '.length);
    expect(displayVals.map((s) => s.label)).toContain('flex');
    expect(displayVals.map((s) => s.label)).toContain('grid');

    const justifyVals = getCssAutocompleteSuggestions('justify-content: sp', 'justify-content: sp'.length);
    expect(justifyVals.map((s) => s.label)).toEqual(['space-between', 'space-around', 'space-evenly']);

    // Unambiguous exact value hides dropdown so Enter adds a new line
    expect(getCssAutocompleteSuggestions('display: grid', 'display: grid'.length)).toEqual([]);

    // Numeric input does not spam keyword suggestions
    expect(getCssAutocompleteSuggestions('padding: 16', 'padding: 16'.length)).toEqual([]);

    // Color property suggests color preset tokens + var(--...) completions
    const colorTokens = [
      { name: 'accent', value: '#3b82f6', category: 'color' as const },
      { name: 'surface', value: '#111111', category: 'color' as const },
    ];
    const colorVals = getCssAutocompleteSuggestions('color: ', 'color: '.length, colorTokens);
    expect(colorVals.some((s) => s.label === 'var(--accent)' && s.colorSwatch === '#3b82f6')).toBe(true);

    const varInsideVals = getCssAutocompleteSuggestions('background: var(--ac', 'background: var(--ac'.length, colorTokens);
    expect(varInsideVals[0]?.label).toBe('--accent');
    expect(varInsideVals[0]?.insertText).toBe('--accent)');

    // Typing standalone `--` or `--size` in ANY property value suggests ALL variables across categories and wraps into `var(--...)`
    const mixedTokens = [
      { name: 'accent', value: '#3b82f6', category: 'color' as const },
      { name: 'size-md', value: '16px', category: 'spacing' as const },
      { name: 'size-lg', value: '24px', category: 'spacing' as const },
      { name: 'radius-card', value: '12px', category: 'radius' as const },
    ];
    const cssRuleVars = [
      {
        key: 'app/globals.css::base::.card',
        source: 'globals' as const,
        selector: '.card',
        baseClasses: ['card'],
        filePath: 'app/globals.css',
        styles: { '--card-size': '320px' },
        range: { start: 0, end: 30 },
      },
    ];

    const allOnDashDash = getCssAutocompleteSuggestions('padding: --', 'padding: --'.length, mixedTokens, cssRuleVars);
    expect(allOnDashDash.map((s) => s.label)).toEqual([
      '--accent',
      '--card-size',
      '--radius-card',
      '--size-lg',
      '--size-md',
    ]);

    const filteredSize = getCssAutocompleteSuggestions('font-size: --size', 'font-size: --size'.length, mixedTokens, cssRuleVars);
    expect(filteredSize.map((s) => s.label)).toEqual(['--size-lg', '--size-md', '--card-size']);
    expect(filteredSize[0]?.insertText).toBe('var(--size-lg);');
    expect(filteredSize[1]?.insertText).toBe('var(--size-md);');

    // Mid-shorthand completion omits trailing semicolon so `1px solid --ac` becomes `1px solid var(--accent)`
    const midShorthand = getCssAutocompleteSuggestions('border: 1px solid --ac', 'border: 1px solid --ac'.length, mixedTokens, cssRuleVars);
    expect(midShorthand[0]?.insertText).toBe('var(--accent)');

    // Typing `--font` matches prefix, trailing segment, mid-word substring, globals.css @theme vars, and app/layout.tsx font variables
    const fontMatches = getCssAutocompleteSuggestions(
      'font-family: --font',
      'font-family: --font'.length,
      [
        { name: 'typo-h1-font', value: 'Syne', category: 'typography' },
        { name: 'headingfont', value: 'Inter', category: 'typography' },
      ],
      [],
      {
        globalsCss: '@theme inline { --font-ui: "Space Grotesk", sans-serif; }',
        layoutCode: "const jb = JetBrains_Mono({ subsets: ['latin'], variable: '--font-jetbrains-mono' });",
      },
    );
    expect(fontMatches.map((m) => m.label)).toEqual([
      '--font-jetbrains-mono',
      '--font-ui',
      '--typo-h1-font',
      '--headingfont',
    ]);
  });

  it('chains property -> value completion in StyleRuleInspectorPopup and keeps Escape scoped to dropdown', () => {
    const store = createStore();
    store.set(activeFilePathAtom, 'app/page.client.tsx');
    store.set(stableCodeAtom, "'use client'; export default function Page() { return <div data-id=\"card-1\" />; }");

    render(<Provider store={store}><SelectorBar /></Provider>);
    fireEvent.click(screen.getByTestId('selector-css-inspector-btn'));

    const textarea = screen.getByTestId('css-inspector-textarea') as HTMLTextAreaElement;
    const textWithPrefix = 'padding: 24px;\ndis';
    fireEvent.change(textarea, {
      target: { value: textWithPrefix, selectionStart: textWithPrefix.length, selectionEnd: textWithPrefix.length },
    });

    expect(screen.getByTestId('css-autocomplete-dropdown')).toBeDefined();
    expect(screen.getByTestId('css-autocomplete-item-display')).toBeDefined();

    // Enter selects 'display: ' and immediately transitions into keyword value suggestions
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('padding: 24px;\ndisplay: ');
    expect(screen.getByTestId('css-autocomplete-dropdown')).toBeDefined();
    expect(screen.getByTestId('css-autocomplete-item-flex')).toBeDefined();
    expect(screen.getByTestId('css-autocomplete-item-grid')).toBeDefined();

    // ArrowDown highlights 'grid', Enter inserts 'grid;'
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('padding: 24px;\ndisplay: grid;');
    expect(screen.queryByTestId('css-autocomplete-dropdown')).toBeNull();

    // Opening autocomplete and pressing Escape dismisses only the dropdown, keeping popup mounted
    const nextText = 'padding: 24px;\ndisplay: grid;\npos';
    fireEvent.change(textarea, {
      target: { value: nextText, selectionStart: nextText.length, selectionEnd: nextText.length },
    });
    expect(screen.getByTestId('css-autocomplete-dropdown')).toBeDefined();
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(screen.queryByTestId('css-autocomplete-dropdown')).toBeNull();
    expect(screen.getByTestId('css-inspector-popup')).toBeDefined();
  });
});
