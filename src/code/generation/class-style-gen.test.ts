import { describe, it, expect } from 'vitest';
import {
  setNodeClassNameInCode,
  updateClassRuleInCode,
  removeClassRuleInCode,
  updatePageStyleClassRuleInCode,
} from './class-style-gen';
import { parseCssClassRules } from '@/code/parsing/css-rules-parser';
import { extractStyleCSS } from '@/code/parsing/parser';

describe('class-style-gen', () => {
  it('sets, updates, and removes className on a JSX node without touching style', () => {
    const src = `export default function Page() { return <div data-id="box-1" style={{ padding: '16px' }}>Hi</div>; }`;
    const added = setNodeClassNameInCode(src, 'box-1', 'hero-card glass');
    expect(added).toContain('className="hero-card glass"');
    expect(added).toContain("style={{ padding: '16px' }}");

    const updated = setNodeClassNameInCode(added, 'box-1', 'hero-card');
    expect(updated).toContain('className="hero-card"');

    const cleared = setNodeClassNameInCode(updated, 'box-1', '');
    expect(cleared).not.toContain('className=');
    expect(cleared).toContain('<div data-id="box-1" style={{ padding: \'16px\' }}>Hi</div>');
  });

  it('creates, updates, deletes properties with empty string, and never adds !important or @layer', () => {
    const initial = `/* keep me */\n:root { --bg: #fff; }\n`;
    const c1 = updateClassRuleInCode(initial, '.hero-card', { padding: '24px', borderRadius: '12px' });
    expect(c1).toContain('/* keep me */');
    expect(c1).not.toContain('!important');
    expect(c1).not.toContain('@layer');
    expect(parseCssClassRules(c1, 'app/globals.css', 'globals')[0].styles).toEqual({
      padding: '24px',
      borderRadius: '12px',
    });

    const c2 = updateClassRuleInCode(c1, '.hero-card', { padding: '', borderRadius: '20px' });
    expect(parseCssClassRules(c2, 'app/globals.css', 'globals')[0].styles).toEqual({
      borderRadius: '20px',
    });

    const c3 = updateClassRuleInCode(c2, '.hero-card', { padding: '12px' }, { mediaMaxWidth: 810 });
    expect(c3).toContain('@media (max-width: 810px)');
    expect(c3).not.toContain('!important');
    const removed = removeClassRuleInCode(c3, '.hero-card', 810);
    expect(parseCssClassRules(removed, 'app/globals.css', 'globals').filter((r) => r.mediaMaxWidth === 810)).toHaveLength(0);
    expect(removed).not.toContain('@media (max-width: 810px)');
  });

  it('deletes rule when all declarations become empty unless keepEmpty is true', () => {
    const initial = `.card {\n  padding: 16px;\n}\n`;
    const deleted = updateClassRuleInCode(initial, '.card', { padding: '' });
    expect(parseCssClassRules(deleted, 'app/globals.css', 'globals')).toHaveLength(0);

    const kept = updateClassRuleInCode('', '.new-card', {}, { keepEmpty: true });
    expect(kept).toContain('.new-card');
    expect(parseCssClassRules(kept, 'app/globals.css', 'globals')).toHaveLength(1);
  });

  it('updates and creates <style> block rules in page TSX via updatePageStyleClassRuleInCode', () => {
    const pageWithoutStyle = `export default function Page() {\n  return (\n    <div data-id="root" style={{ width: '100%' }}>\n      <div data-id="c1" className="card">Hello</div>\n    </div>\n  );\n}`;
    const withStyle = updatePageStyleClassRuleInCode(pageWithoutStyle, '.card', { padding: '24px', borderRadius: '12px' });
    expect(withStyle).toContain('<style>{`');
    expect(withStyle).not.toContain('!important');
    const rules1 = parseCssClassRules(extractStyleCSS(withStyle), 'app/page.client.tsx', 'page-style');
    expect(rules1).toHaveLength(1);
    expect(rules1[0].styles).toEqual({ padding: '24px', borderRadius: '12px' });

    const updatedHover = updatePageStyleClassRuleInCode(withStyle, '.card:hover', { transform: 'translateY(-4px)' });
    const rules2 = parseCssClassRules(extractStyleCSS(updatedHover), 'app/page.client.tsx', 'page-style');
    expect(rules2).toHaveLength(2);
    expect(rules2[1].selector).toBe('.card:hover');
    expect(rules2[1].styles).toEqual({ transform: 'translateY(-4px)' });
  });

  it('keeps base class rules above @media blocks and sorts @media blocks widest-first without touching :root token queries', () => {
    const withTokensAndMobile = [
      ':root { --typo-h1-size: 76px; }',
      '@media (max-width: 809px) {',
      '  :root { --typo-h1-size: 44px; }',
      '}',
      '',
      '.old-base { color: black; }',
      '',
      '@media (max-width: 640px) {',
      '  .grid { grid-template-columns: 1fr; }',
      '}',
      '',
    ].join('\n');

    // Adding a wider @media (max-width: 810px) must insert BEFORE @media (max-width: 640px)
    const withTablet = updateClassRuleInCode(withTokensAndMobile, '.grid', { gridTemplateColumns: 'repeat(2, 1fr)' }, { mediaMaxWidth: 810 });
    expect(withTablet.indexOf('@media (max-width: 810px)')).toBeLessThan(withTablet.indexOf('@media (max-width: 640px)'));

    // Adding a base rule later must still place it BEFORE @media (max-width: 810px) and AFTER :root tokens
    const withLateBase = updateClassRuleInCode(withTablet, '.grid', { gridTemplateColumns: 'repeat(4, 1fr)' });
    const rootTokenMediaIdx = withLateBase.indexOf('@media (max-width: 809px)');
    const baseGridIdx = withLateBase.indexOf('.grid {\n  grid-template-columns: repeat(4, 1fr);');
    const tabletMediaIdx = withLateBase.indexOf('@media (max-width: 810px)');
    const mobileMediaIdx = withLateBase.indexOf('@media (max-width: 640px)');

    expect(rootTokenMediaIdx).toBeGreaterThan(-1);
    expect(baseGridIdx).toBeGreaterThan(rootTokenMediaIdx);
    expect(baseGridIdx).toBeLessThan(tabletMediaIdx);
    expect(tabletMediaIdx).toBeLessThan(mobileMediaIdx);
  });
});
