/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createStore, getDefaultStore } from 'jotai';
import { projectFS } from '@/code/project/project-fs';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { codeComponentInspectContextAtom } from '@/code/stores/code-component-inspect-store';
import { nodesAtom } from '@/code/stores/store';
import { visibleViewportsAtom } from '@/code/stores/viewport-store';
import { computeFileEntryBounds, enterComponentFile } from './component-navigation';

describe('enterComponentFile visual code component routing', () => {
  beforeEach(() => {
    for (const f of projectFS.listFiles()) projectFS.deleteFile(f);
    getDefaultStore().set(codeComponentInspectContextAtom, null);
  });

  it('routes Level 0 (WebGL) code components to revealComponentTool / openCodeEditor', () => {
    projectFS.writeFile('components/Shader.tsx', `
      /** @controls { "speed": { "type": "number", "default": 1 } } */
      import * as THREE from 'three';
      export default function Shader() { return <canvas />; }
    `);
    const revealComponentTool = vi.fn();
    const setActiveFile = vi.fn();
    enterComponentFile(
      { fromFilePath: 'app/page.client.tsx', componentFilePath: 'components/Shader.tsx' },
      {
        setActiveFile, setBreadcrumb: vi.fn(), setSelectedIds: vi.fn(),
        setUpdatingFromCanvas: vi.fn(), setInteractingViewport: vi.fn(),
        getNodes: () => new Map(), revealComponentTool,
      },
    );
    expect(revealComponentTool).toHaveBeenCalledTimes(1);
    expect(setActiveFile).not.toHaveBeenCalled();
  });

  it('enters Visual Code Component Mode for Level 2 gallery and stores preview props', () => {
    projectFS.writeFile('components/Gallery.tsx', `
      /** @controls { "title": { "type": "text", "default": "Works" } } */
      export default function Gallery({ title = 'Works' }) {
        return <section><header><h2>{title}</h2></header><div className="grid"><article>Card</article></div></section>;
      }
    `);
    const revealComponentTool = vi.fn();
    const setActiveFile = vi.fn();
    enterComponentFile(
      {
        fromFilePath: 'app/page.client.tsx',
        componentFilePath: 'components/Gallery.tsx',
        instancePreviewProps: { title: 'My Portfolio' },
        instanceWidth: 1120,
      },
      {
        setActiveFile, setBreadcrumb: vi.fn(), setSelectedIds: vi.fn(),
        setUpdatingFromCanvas: vi.fn(), setInteractingViewport: vi.fn(),
        getNodes: () => new Map(), revealComponentTool,
      },
    );
    expect(revealComponentTool).not.toHaveBeenCalled();
    expect(setActiveFile).toHaveBeenCalledWith('components/Gallery.tsx');
    const ctx = getDefaultStore().get(codeComponentInspectContextAtom);
    expect(ctx?.filePath).toBe('components/Gallery.tsx');
    expect(ctx?.editability.level).toBe(2);
    expect(ctx?.previewProps.title).toBe('My Portfolio');
    expect(ctx?.artboardWidth).toBe(1120);
    expect(ctx?.interactionMode).toBe('select');
  });

  it('respects forceCodeEditor option even on Level 2 code components', () => {
    projectFS.writeFile('components/Gallery.tsx', `
      /** @controls { "title": { "type": "text", "default": "Works" } } */
      export default function Gallery({ title = 'Works' }) {
        return <section><header><h2>{title}</h2></header><div><article>Card</article></div></section>;
      }
    `);
    const openCodeEditor = vi.fn();
    const setActiveFile = vi.fn();
    enterComponentFile(
      {
        fromFilePath: 'app/page.client.tsx',
        componentFilePath: 'components/Gallery.tsx',
        forceCodeEditor: true,
      },
      {
        setActiveFile, setBreadcrumb: vi.fn(), setSelectedIds: vi.fn(),
        setUpdatingFromCanvas: vi.fn(), setInteractingViewport: vi.fn(),
        getNodes: () => new Map(), openCodeEditor,
      },
    );
    expect(openCodeEditor).toHaveBeenCalledWith('components/Gallery.tsx');
    expect(setActiveFile).not.toHaveBeenCalled();
    expect(getDefaultStore().get(codeComponentInspectContextAtom)).toBeNull();
  });

  it('computes estimated entry bounds from inspect artboardWidth or @defaultWidth', () => {
    projectFS.writeFile('components/Card.tsx', `
      /** @defaultWidth 640 */
      /** @controls { "title": { "type": "text", "default": "Hi" } } */
      export default function Card({ title = 'Hi' }) {
        return <div><h2>{title}</h2><p>Body</p></div>;
      }
    `);
    expect(computeFileEntryBounds('components/Card.tsx')).toEqual({
      left: 0,
      top: 0,
      width: 640,
      height: 400,
      estimated: true,
    });
  });

  it('exposes a single Component viewport in visibleViewportsAtom and parses with codeComponentInspect in nodesAtom', () => {
    projectFS.writeFile('components/Tabs.tsx', `
      /** @controls { "items": { "type": "objectList", "default": [] } } */
      import { useState } from 'react';
      export default function Tabs({ items = [] }: { items?: Array<{ title: string }> }) {
        const [active, setActive] = useState(0);
        return (
          <section style={{ padding: '16px', opacity: active === 0 ? 1 : 0.5 }}>
            <header className={\`tab \${active === 0 ? 'is-active' : ''}\`}>Tab</header>
            <div>{items.map((item, i) => <span key={i}>{item.title}</span>)}</div>
          </section>
        );
      }
    `);

    const store = createStore();
    store.set(activeFilePathAtom, 'components/Tabs.tsx');
    store.set(codeComponentInspectContextAtom, {
      filePath: 'components/Tabs.tsx',
      editability: {
        level: 2,
        reason: 'full-visual-and-structural-editability',
        editableElementCount: 4,
        hasCssClasses: true,
        hasCmsBindings: false,
        supportsStructuralReorder: true,
      },
      previewProps: {},
      artboardWidth: 960,
      artboardHeight: 'auto',
      interactionMode: 'select',
      activeCloneIndex: 0,
      remountNonce: 0,
      propCmsMap: { items: 'works' },
    });

    const vps = store.get(visibleViewportsAtom);
    expect(vps).toEqual([{
      id: 'desktop',
      label: 'Component',
      width: 960,
      isPrimary: true,
      order: 0,
      x: 0,
      y: 0,
    }]);

    const nodes = store.get(nodesAtom);
    const root = nodes.get('__cc_0');
    expect(root).toBeDefined();
    expect(root?.dynamicStyleKeys).toHaveProperty('opacity');
    const header = nodes.get('__cc_1');
    expect(header?.detectedDynamicClasses).toEqual(['tab', 'is-active']);
  });
});
