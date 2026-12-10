import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { analyzeCodeComponentVisualMode } from './visual-editability';

describe('analyzeCodeComponentVisualMode', () => {
  it('returns Level 0 for CDN URLs and syntax errors', () => {
    expect(analyzeCodeComponentVisualMode('https://cdn.example.com/comp.mjs').level).toBe(0);
    expect(analyzeCodeComponentVisualMode('export default function Broken( { return <div').level).toBe(0);
  });

  it('returns Level 0 for WebGL / Three.js / canvas-only components', () => {
    const webgl = `
      import * as THREE from 'three';
      export default function ShaderBg() {
        return <canvas style={{ width: '100%', height: '100%' }} />;
      }
    `;
    const r = analyzeCodeComponentVisualMode(webgl);
    expect(r.level).toBe(0);
    expect(r.reason).toMatch(/webgl|canvas|three/i);
  });

  it('returns Level 0 for imperative innerHTML / createElement-only components', () => {
    const imp = `
      export default function Raw() {
        return <div dangerouslySetInnerHTML={{ __html: '<p>x</p>' }} />;
      }
    `;
    expect(analyzeCodeComponentVisualMode(imp).level).toBe(0);
  });

  it('returns Level 1 when JSX exists but has no multi-child static container for safe reorder', () => {
    const singleChain = `
      export default function Badge({ open }: { open?: boolean }) {
        if (!open) return <div style={{ padding: '8px' }}>Closed</div>;
        return <div className="badge-wrap" style={{ padding: '12px' }}><span>Open</span></div>;
      }
    `;
    const r = analyzeCodeComponentVisualMode(singleChain);
    expect(r.level).toBe(1);
    expect(r.supportsStructuralReorder).toBe(false);
    expect(r.hasCssClasses).toBe(true);
  });

  it('returns Level 2 for an interactive CMS gallery with filters and cards', () => {
    const gallery = `
      import React, { useState, useMemo } from 'react';
      import works from '@/cms/works.json';
      export default function InteractiveGallery() {
        const [cat, setCat] = useState('all');
        const filtered = useMemo(() => cat === 'all' ? works : works.filter((w: any) => w.category === cat), [cat]);
        return (
          <section className="gal-section" style={{ padding: '64px 24px' }}>
            <div className="gal-filters" style={{ display: 'flex', gap: '8px' }}>
              <button onClick={() => setCat('all')}>All</button>
              <button onClick={() => setCat('web')}>Web</button>
            </div>
            <div className="gal-grid" style={{ display: 'grid', gap: '24px' }}>
              {filtered.map((item: any) => (
                <article key={item.id} className="gal-card" style={{ borderRadius: '16px' }}>
                  <img src={item.image} alt={item.title} />
                  <h3>{item.title}</h3>
                </article>
              ))}
            </div>
          </section>
        );
      }
    `;
    const r = analyzeCodeComponentVisualMode(gallery);
    expect(r.level).toBe(2);
    expect(r.hasCssClasses).toBe(true);
    expect(r.hasCmsBindings).toBe(true);
    expect(r.supportsStructuralReorder).toBe(true);
    expect(r.editableElementCount).toBeGreaterThanOrEqual(6);
  });

  it('classifies real workspace HeroInteractiveShowcase.tsx as Level 2', () => {
    const filePath = path.resolve(process.cwd(), 'components/HeroInteractiveShowcase.tsx');
    if (!fs.existsSync(filePath)) return;
    const code = fs.readFileSync(filePath, 'utf8');
    const r = analyzeCodeComponentVisualMode(code);
    expect(r.level).toBe(2);
    expect(r.editableElementCount).toBeGreaterThan(10);
  });
});
