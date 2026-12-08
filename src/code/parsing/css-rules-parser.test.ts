import { describe, it, expect } from 'vitest';
import {
  parseCssClassRules,
  extractProjectClassNames,
  buildClassSelector,
} from './css-rules-parser';

describe('css-rules-parser', () => {
  const sampleCSS = `
    :root { --color-bg: #faf7f2; }

    .hero-card {
      padding: 32px;
      border-radius: 16px;
      transition: transform 300ms ease;
    }
    .hero-card.featured {
      border-color: var(--color-brand);
    }
    @media (max-width: 810px) {
      .hero-card {
        padding: 20px;
      }
    }

    .hero-card:hover {
      transform: translateY(-4px);
    }
    .hero-card:hover .card-img {
      transform: scale(1.04);
    }
  `;

  it('parses base classes, combo classes, @media rules, states, and descendant selectors', () => {
    const rules = parseCssClassRules(sampleCSS, 'app/globals.css', 'globals');
    expect(rules).toHaveLength(5);

    const base = rules.find((r) => r.selector === '.hero-card' && r.mediaMaxWidth === undefined)!;
    expect(base.baseClasses).toEqual(['hero-card']);
    expect(base.styles).toEqual({
      padding: '32px',
      borderRadius: '16px',
      transition: 'transform 300ms ease',
    });

    const tablet = rules.find((r) => r.selector === '.hero-card' && r.mediaMaxWidth === 810)!;
    expect(tablet.styles.padding).toBe('20px');

    const hover = rules.find((r) => r.selector === '.hero-card:hover')!;
    expect(hover.pseudo).toBe('hover');
    expect(hover.descendant).toBeUndefined();

    const descHover = rules.find((r) => r.selector === '.hero-card:hover .card-img')!;
    expect(descHover.baseClasses).toEqual(['hero-card']);
    expect(descHover.pseudo).toBe('hover');
    expect(descHover.descendant).toBe('.card-img');

    expect(extractProjectClassNames(rules)).toEqual(['card-img', 'featured', 'hero-card']);
  });

  it('builds canonical selectors consistently', () => {
    expect(buildClassSelector(['hero-card', 'featured'])).toBe('.hero-card.featured');
    expect(buildClassSelector(['hero-card'], 'hover')).toBe('.hero-card:hover');
    expect(buildClassSelector(['hero-card'], 'before')).toBe('.hero-card::before');
    expect(buildClassSelector(['hero-card'], 'hover', '> img')).toBe('.hero-card:hover > img');
    expect(buildClassSelector(['hero-card'], 'custom::nth-child(2n)')).toBe('.hero-card:nth-child(2n)');
  });

  it('skips @keyframes, @font-face, @import, :root, resets, and [data-id] rules, and handles comments/strings', () => {
    const css = `
      @import url('https://fonts.googleapis.com/css2?family=Inter&display=swap');
      @font-face { font-family: 'Custom'; src: url('/font.woff2'); }
      @keyframes floatUp { 0% { opacity: 0; } 100% { opacity: 1; } }
      *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
      :root { --bg: #fff; }
      :root.dark { --bg: #000; }
      [data-id="box-1"] { color: red; }
      /* .commented-out { color: blue; } */
      .badge::before {
        content: "a; { b }";
        background-image: url("data:image/svg+xml;utf8,<svg></svg>");
        color: #111 !important;
      }
      @layer components {
        .layered-btn {
          padding: 12px 20px;
        }
      }
    `;
    const rules = parseCssClassRules(css, 'app/globals.css', 'globals');
    expect(rules).toHaveLength(2);
    expect(rules[0].selector).toBe('.badge::before');
    expect(rules[0].pseudo).toBe('before');
    expect(rules[0].styles).toEqual({
      content: '"a; { b }"',
      backgroundImage: 'url("data:image/svg+xml;utf8,<svg></svg>")',
      color: '#111',
    });
    expect(rules[1].selector).toBe('.layered-btn');
    expect(rules[1].layer).toBe('components');
    expect(rules[1].styles).toEqual({ padding: '12px 20px' });
  });

  it('records exact byte ranges for rules', () => {
    const css = `/* top */\n.alpha { color: red; }\n@media (max-width: 390px) {\n  .alpha { color: blue; }\n}\n`;
    const rules = parseCssClassRules(css, 'app/globals.css', 'globals');
    expect(rules).toHaveLength(2);
    expect(css.slice(rules[0].range.start, rules[0].range.end)).toBe('.alpha { color: red; }');
    expect(css.slice(rules[1].range.start, rules[1].range.end)).toBe('.alpha { color: blue; }');
  });
});
