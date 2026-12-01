// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  collectUsedFontFamilies,
  collectSandboxFontEmbedCSS,
  resetFontEmbedCache,
} from './font-embed';

describe('font-embed', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetFontEmbedCache();
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('resolves CSS custom property font families via getComputedStyle instead of raw var(...)', () => {
    const heading = document.createElement('h2');
    heading.style.fontFamily = 'var(--typo-h2-fluid-font)';
    const span = document.createElement('span');
    span.textContent = 'ЦИФРОВИЙ';
    heading.appendChild(span);

    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      if (el === heading || el === span) {
        return { fontFamily: '"Compacta Mobsters", Ubuntu, sans-serif' } as CSSStyleDeclaration;
      }
      return { fontFamily: '' } as CSSStyleDeclaration;
    });

    const used = collectUsedFontFamilies(heading);
    expect(used.has('compacta mobsters')).toBe(true);
    expect(used.has('ubuntu')).toBe(true);
    expect(used.has('sans-serif')).toBe(false);
    expect(Array.from(used).some((f) => f.startsWith('var('))).toBe(false);
  });

  it('embeds matching [data-canvas-fonts] @font-face as base64 data URI, skips unused families, and caches fetches', async () => {
    const fontsStyle = document.createElement('style');
    fontsStyle.setAttribute('data-canvas-fonts', 'true');
    fontsStyle.textContent = `
      @font-face {
        font-family: 'Compacta Mobsters';
        src: url('/api/uploads/compacta.woff2') format('woff2');
        font-weight: 400;
        font-style: normal;
      }
      @font-face {
        font-family: 'Compacta Mobsters';
        src: url('/api/uploads/compacta.woff2') format('woff2');
        font-weight: 700;
        font-style: normal;
      }
      @font-face {
        font-family: 'UnusedDisplayFont';
        src: url('/api/uploads/unused.woff2') format('woff2');
        font-weight: 400;
      }
    `;
    document.head.appendChild(fontsStyle);

    const heading = document.createElement('h1');
    heading.style.fontFamily = 'var(--typo-heading1-font)';
    heading.textContent = 'IMPCT';
    document.body.appendChild(heading);

    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      fontFamily: '"Compacta Mobsters", sans-serif',
    } as CSSStyleDeclaration);

    const fontBytes = new Uint8Array([0x77, 0x4f, 0x46, 0x32]).buffer; // 'wOF2'
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'font/woff2' },
      arrayBuffer: async () => fontBytes,
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const css1 = await collectSandboxFontEmbedCSS(heading);
    expect(css1).toContain("font-family: 'Compacta Mobsters'");
    expect(css1).toContain('data:font/woff2;base64,d09GMg==');
    expect(css1).not.toContain('UnusedDisplayFont');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second capture reuses cached base64 font data with 0 extra network requests
    const css2 = await collectSandboxFontEmbedCSS(heading);
    expect(css2).toBe(css1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fetches Google Fonts @import and <link> stylesheets and embeds matching @font-face subsets', async () => {
    const fontsStyle = document.createElement('style');
    fontsStyle.setAttribute('data-canvas-fonts', 'true');
    fontsStyle.textContent = `@import url('https://fonts.googleapis.com/css2?family=Ubuntu:wght@400;700&display=swap');`;
    document.head.appendChild(fontsStyle);

    const p = document.createElement('p');
    p.textContent = 'Body';
    document.body.appendChild(p);

    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      fontFamily: 'Ubuntu, sans-serif',
    } as CSSStyleDeclaration);

    const gfCss = `
      @font-face {
        font-family: 'Ubuntu';
        font-weight: 400;
        src: url(https://fonts.gstatic.com/s/ubuntu/v20/cyrillic.woff2) format('woff2');
      }
    `;
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('fonts.googleapis.com')) {
        return { ok: true, text: async () => gfCss };
      }
      return {
        ok: true,
        headers: { get: () => 'font/woff2' },
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      };
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const css = await collectSandboxFontEmbedCSS(p);
    expect(css).toContain("font-family: 'Ubuntu'");
    expect(css).toContain('data:font/woff2;base64,AQID');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('degrades gracefully without caching transient fetch failures', async () => {
    const fontsStyle = document.createElement('style');
    fontsStyle.setAttribute('data-canvas-fonts', 'true');
    fontsStyle.textContent = `
      @font-face {
        font-family: 'FlakyFont';
        src: url('/api/uploads/flaky.woff2') format('woff2');
      }
    `;
    document.head.appendChild(fontsStyle);

    const el = document.createElement('p');
    document.body.appendChild(el);
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      fontFamily: 'FlakyFont',
    } as CSSStyleDeclaration);

    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => 'font/woff2' },
        arrayBuffer: async () => new Uint8Array([9, 8]).buffer,
      });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const first = await collectSandboxFontEmbedCSS(el);
    expect(first).toContain('/api/uploads/flaky.woff2');

    // Second attempt retries instead of staying poisoned
    const second = await collectSandboxFontEmbedCSS(el);
    expect(second).toContain('data:font/woff2;base64,CQg=');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
