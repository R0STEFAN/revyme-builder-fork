import { describe, it, expect } from 'vitest';
import {
  ensureNodeDataIdSurgical,
  updateCodeComponentStyleSurgical,
} from './code-component-surgical-gen';

const SAMPLE = `'use client';
import React, { useState } from 'react';

// Important header comment — must survive byte-for-byte!
export default function Gallery({ style }: { style?: React.CSSProperties }) {
  const [active, setActive] = useState(false);
  const cardStyle = { boxShadow: '0 4px 12px rgba(0,0,0,0.1)' };

  return (
    <section
      data-id="gal-root"
      style={{
        padding: '24px',
        backgroundColor: active ? '#000' : '#fff',
        ...style,
      }}
    >
      <div className="bar">
        <button style={cardStyle}>Filter</button>
      </div>
    </section>
  );
}
`;

describe('code-component-surgical-gen', () => {
  it('updates static inline styles, inserts new keys before ...spread, deletes empty-string keys, and skips dynamic keys', () => {
    const res = updateCodeComponentStyleSurgical(SAMPLE, 'gal-root', {
      padding: '48px',
      borderRadius: '16px',
      backgroundColor: '#ff0000', // dynamic ternary -> MUST be skipped!
    });

    expect(res.resolvedNodeId).toBe('gal-root');
    expect(res.mintedDataId).toBe(false);
    expect(res.skippedDynamicKeys).toEqual(['backgroundColor']);
    expect(res.code).toContain("padding: '48px'");
    expect(res.code).toContain("borderRadius: '16px'");
    expect(res.code).toContain("backgroundColor: active ? '#000' : '#fff'");
    // New key inserted BEFORE ...style spread
    expect(res.code.indexOf("borderRadius: '16px'")).toBeLessThan(res.code.indexOf('...style'));
    // Header & hooks untouched byte-for-byte
    const beforeReturnOrig = SAMPLE.slice(0, SAMPLE.indexOf('return ('));
    const beforeReturnNext = res.code.slice(0, res.code.indexOf('return ('));
    expect(beforeReturnNext).toBe(beforeReturnOrig);

    // Empty string removes static key
    const cleared = updateCodeComponentStyleSurgical(res.code, 'gal-root', { padding: '' });
    expect(cleared.code).not.toContain("padding: '48px'");
    expect(cleared.code).toContain("backgroundColor: active ? '#000' : '#fff'");
  });

  it('lazily injects data-id when editing an element with ephemeral __cc_N and adds style={{}} if missing', () => {
    const res = updateCodeComponentStyleSurgical(SAMPLE, '__cc_1', { gap: '12px' });
    expect(res.mintedDataId).toBe(true);
    expect(res.resolvedNodeId).not.toMatch(/^__cc_/);
    expect(res.code).toContain(`data-id="${res.resolvedNodeId}"`);
    expect(res.code).toContain("style={{ gap: '12px' }}");
    // Only the edited tag got data-id; button still has none
    expect((res.code.match(/data-id="/g) || []).length).toBe(2);
  });

  it('safely wraps style={cardStyle} into style={{ ...cardStyle, key: val }} on edit', () => {
    const res = updateCodeComponentStyleSurgical(SAMPLE, '__cc_2', { padding: '10px 16px' });
    expect(res.mintedDataId).toBe(true);
    expect(res.code).toContain("style={{ ...cardStyle, padding: '10px 16px' }}");
  });

  it('ensureNodeDataIdSurgical is idempotent for explicit data-id', () => {
    const r = ensureNodeDataIdSurgical(SAMPLE, 'gal-root');
    expect(r.code).toBe(SAMPLE);
    expect(r.mintedDataId).toBe(false);
  });

  it('allows overriding dynamic style keys when forceDetachDynamic is true', () => {
    const res = updateCodeComponentStyleSurgical(
      SAMPLE,
      'gal-root',
      { backgroundColor: '#ff0000' },
      { forceDetachDynamic: true },
    );
    expect(res.skippedDynamicKeys).toEqual([]);
    expect(res.code).toContain("backgroundColor: '#ff0000'");
    expect(res.code).not.toContain("active ? '#000' : '#fff'");
  });

  it('handles CSS custom properties, single quotes in values, self-closing tags, and numeric/negative/template static values', () => {
    const selfClosing = `export function Icon() {\n  return <img src="/a.png" style={{ opacity: -1, zIndex: \`2\`, margin: '4px' }} />;\n}\n`;
    const res = updateCodeComponentStyleSurgical(selfClosing, '__cc_0', {
      opacity: '0.5',
      zIndex: '10',
      margin: '',
      '--accent': "url('a.png')",
    });
    expect(res.mintedDataId).toBe(true);
    expect(res.code).toContain("opacity: '0.5'");
    expect(res.code).toContain("zIndex: '10'");
    expect(res.code).not.toContain('margin:');
    expect(res.code).toContain(`'--accent': "url('a.png')"`);

    const bareSelfClosing = `export function Hr() {\n  return <hr />;\n}\n`;
    const res2 = updateCodeComponentStyleSurgical(bareSelfClosing, '__cc_0', { height: '2px' });
    expect(res2.code).toContain(`data-id="${res2.resolvedNodeId}"`);
    expect(res2.code).toContain("style={{ height: '2px' }} />");
  });

  it('expands shorthand style property cleanly when forceDetachDynamic is true', () => {
    const shorthandCode = `export default function Card({ backgroundColor }: { backgroundColor: string }) {\n  return <div data-id="card" style={{ backgroundColor, padding: '12px' }} />;\n}\n`;
    const skipped = updateCodeComponentStyleSurgical(shorthandCode, 'card', { backgroundColor: '#111' });
    expect(skipped.skippedDynamicKeys).toEqual(['backgroundColor']);
    expect(skipped.code).toBe(shorthandCode);

    const detached = updateCodeComponentStyleSurgical(
      shorthandCode,
      'card',
      { backgroundColor: '#111' },
      { forceDetachDynamic: true },
    );
    expect(detached.code).toContain("backgroundColor: '#111'");
    expect(detached.code).toContain("padding: '12px'");
  });

  it('updatePageStyleClassRuleInCode inserts <style> inside root tag even when root has no data-id or inline style', async () => {
    const { updatePageStyleClassRuleInCode } = await import('./class-style-gen');
    const bare = `export default function Bare() {\n  return (\n    <section className="gal-root">\n      <div className="card">Hi</div>\n    </section>\n  );\n}\n`;
    const next = updatePageStyleClassRuleInCode(bare, '.card', { padding: '20px' });
    expect(next).toContain('<style>{`');
    expect(next).toContain('.card {');
    expect(next).toContain('padding: 20px;');
  });

  it('updateCodeComponentBreakpointStyleSurgical inserts, updates, and clears @media [data-id] rules while preserving keyframes and classes', async () => {
    const { updateCodeComponentBreakpointStyleSurgical } = await import('./code-component-surgical-gen');
    const comp = `export default function CardGrid() {
  return (
    <section>
      <style>{\`
        @keyframes fadeUp { from { opacity: 0; } to { opacity: 1; } }
        .card-pill { border-radius: 999px; }
      \`}</style>
      <div style={{ padding: '24px' }}>Card</div>
    </section>
  );
}
`;
    const added = updateCodeComponentBreakpointStyleSurgical(comp, '__cc_1', 680, {
      padding: '12px',
      fontSize: '14px',
    });
    expect(added.mintedDataId).toBe(true);
    expect(added.code).toContain(`data-id="${added.resolvedNodeId}"`);
    expect(added.code).toContain('@keyframes fadeUp');
    expect(added.code).toContain('.card-pill { border-radius: 999px; }');
    expect(added.code).toContain(`@media (max-width: 680px) {\n  [data-id="${added.resolvedNodeId}"] { padding: 12px !important; font-size: 14px !important; }\n}`);

    const updated = updateCodeComponentBreakpointStyleSurgical(added.code, added.resolvedNodeId, 680, {
      padding: '8px',
      fontSize: '',
    });
    expect(updated.mintedDataId).toBe(false);
    expect(updated.code).toContain(`[data-id="${added.resolvedNodeId}"] { padding: 8px !important; }`);
    expect(updated.code).not.toContain('font-size:');

    const cleared = updateCodeComponentBreakpointStyleSurgical(updated.code, added.resolvedNodeId, 680, {
      padding: '',
    });
    expect(cleared.code).not.toContain('@media (max-width: 680px)');
    expect(cleared.code).toContain('@keyframes fadeUp');
  });
});
