import { describe, it, expect } from 'vitest';
import {
  parseCodeComponentDefaultSize,
  parseCodeComponentLayoutMeta,
  parseComponentControlsMeta,
  isSectionCodeComponent,
} from './controls-parser';
import { getCodeComponentInsertSize } from './component-registry';

describe('controls-parser fluid sizing & @section annotation', () => {
  it('supports fluid 100% width and auto height annotations', () => {
    const code = `
      'use client';
      /** @section true */
      /** @defaultWidth 100% */
      /** @defaultHeight auto */
      /** @controls { "headline": { "type": "text", "label": "Headline", "default": "Studio" } } */
      export default function HeroSection({ headline = 'Studio' }: { headline?: string }) {
        return <section data-id="root"><h1>{headline}</h1></section>;
      }
    `;
    const size = parseCodeComponentLayoutMeta(code);
    expect(size.width).toBe('100%');
    expect(size.height).toBe('auto');
    expect(size.isSection).toBe(true);
    expect(isSectionCodeComponent(code)).toBe(true);
    expect(parseComponentControlsMeta(code)?.controls.headline.type).toBe('text');
  });

  it('normalizes fill -> 100% and preserves fit-content and numeric pixel sizes', () => {
    const code = `
      /** @defaultWidth fill */
      /** @defaultHeight fit-content */
      export default function Band() { return <div />; }
    `;
    const meta = parseCodeComponentLayoutMeta(code);
    expect(meta).toEqual({ width: '100%', height: 'fit-content', isSection: false });
  });

  it('keeps parseCodeComponentDefaultSize returning numeric pixel sizes only for backward compatibility', () => {
    const fluid = `/** @defaultWidth 100% */\n/** @defaultHeight auto */`;
    expect(parseCodeComponentDefaultSize(fluid)).toEqual({ width: null, height: null });

    const px = `/** @defaultWidth 640 */\n/** @defaultHeight 360 */`;
    expect(parseCodeComponentDefaultSize(px)).toEqual({ width: 640, height: 360 });
    expect(parseCodeComponentLayoutMeta(px)).toEqual({ width: 640, height: 360, isSection: false });
  });

  it('formats getCodeComponentInsertSize without appending px to 100% or auto', () => {
    const code = `
      'use client';
      /** @section true */
      /** @defaultWidth 100% */
      /** @defaultHeight auto */
      /** @controls {} */
      export default function Hero({ style }: { style?: React.CSSProperties }) {
        return <section style={{ ...style }}>Hero</section>;
      }
    `;
    expect(getCodeComponentInsertSize(code)).toEqual({ width: '100%', height: 'auto' });

    const fitCode = `
      /** @defaultWidth fill */
      /** @defaultHeight fit-content */
      export default function Strip() { return <div />; }
    `;
    expect(getCodeComponentInsertSize(fitCode)).toEqual({ width: '100%', height: 'fit-content' });
  });
});
