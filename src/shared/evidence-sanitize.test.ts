import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { trace } from './debug-trace';
import {
  sanitizeOuterHtmlSnippet,
  sanitizeTracePayload,
  sanitizeUrlAttribute,
} from './evidence-sanitize';

describe('evidence-sanitize', () => {
  it('redacts data/blob URLs, credentials, secret attributes, and truncates oversized trace strings', () => {
    expect(sanitizeUrlAttribute('data:image/png;base64,AAAA')).toBe('[redacted]');
    expect(sanitizeUrlAttribute('https://user:pass@example.com/p?token=123#hash')).toBe('https://example.com/p');
    const html = `<input type="password" value="secret123" data-api-key="k9" /><img src="data:image/svg+xml;utf8,<svg/>" />`;
    const clean = sanitizeOuterHtmlSnippet(html, 512);
    expect(clean).not.toContain('secret123');
    expect(clean).not.toContain('k9');
    expect(clean).toContain('[redacted]');
    const payload = sanitizeTracePayload({ token: 'abc', big: 'x'.repeat(500) }, 64) as Record<string, string>;
    expect(payload.token).toBe('[redacted]');
    expect(payload.big.length).toBeLessThanOrEqual(80);
  });

  describe('sanitizeUrlAttribute', () => {
    it('redacts dangerous schemes case-insensitively and with whitespace/control chars', () => {
      expect(sanitizeUrlAttribute('  DATA:text/html,<script>alert(1)</script> ')).toBe('[redacted]');
      expect(sanitizeUrlAttribute('blob:https://app.example.com/1234-5678')).toBe('[redacted]');
      expect(sanitizeUrlAttribute('JavaScript:alert(1)')).toBe('[redacted]');
      expect(sanitizeUrlAttribute('java\tscript:alert(1)')).toBe('[redacted]');
      expect(sanitizeUrlAttribute('vbscript:msgbox(1)')).toBe('[redacted]');
    });

    it('strips credentials, query, and hash from URLs with userinfo and handles protocol-relative URLs', () => {
      expect(sanitizeUrlAttribute('https://admin@example.com/dashboard?foo=bar#top')).toBe('https://example.com/dashboard');
      expect(sanitizeUrlAttribute('https://:pass@example.com/dashboard?foo=bar')).toBe('https://example.com/dashboard');
      expect(sanitizeUrlAttribute('//user:pass@cdn.example.com/img.png?token=abc#v1')).toBe('//cdn.example.com/img.png');
    });

    it('preserves clean relative URLs, anchors, mailto, and safe query params while redacting sensitive params', () => {
      expect(sanitizeUrlAttribute('/about')).toBe('/about');
      expect(sanitizeUrlAttribute('#anchor')).toBe('#anchor');
      expect(sanitizeUrlAttribute('./assets/logo.svg')).toBe('./assets/logo.svg');
      expect(sanitizeUrlAttribute('mailto:hello@example.com')).toBe('mailto:hello@example.com');
      expect(sanitizeUrlAttribute('https://images.unsplash.com/photo-1?w=800&auto=format')).toBe(
        'https://images.unsplash.com/photo-1?w=800&auto=format',
      );

      const relToken = sanitizeUrlAttribute('/callback?token=secret-tok&next=/home');
      expect(relToken).not.toContain('secret-tok');
      expect(relToken).toContain('/callback');
      expect(relToken).toContain('next=/home');

      const oauthHash = sanitizeUrlAttribute('https://example.com/cb#access_token=jwt123&token_type=bearer');
      expect(oauthHash).not.toContain('jwt123');
    });

    it('truncates excessively long URLs cleanly', () => {
      const longUrl = `https://example.com/${'a'.repeat(1000)}`;
      const cleaned = sanitizeUrlAttribute(longUrl);
      expect(cleaned.length).toBeLessThanOrEqual(512);
      expect(cleaned.endsWith('...')).toBe(true);
    });
  });

  describe('sanitizeOuterHtmlSnippet', () => {
    it('redacts password and token/secret input values regardless of attribute order', () => {
      const html = [
        '<input value="pw-before" type="password" />',
        "<input type='password' value='pw-single'>",
        '<input name="api_token" value="tok-val" />',
        '<input id="user-secret" value="sec-val" />',
        '<input type="text" value="visible-text" data-node-id="n1" />',
      ].join('');

      const clean = sanitizeOuterHtmlSnippet(html);
      expect(clean).not.toContain('pw-before');
      expect(clean).not.toContain('pw-single');
      expect(clean).not.toContain('tok-val');
      expect(clean).not.toContain('sec-val');
      expect(clean).toContain('visible-text');
      expect(clean).toContain('data-node-id="n1"');
    });

    it('redacts sensitive data-* and auth header attributes while keeping safe data-* attributes', () => {
      const html = '<div data-id="box-1" data-token="t1" data-client-secret="s1" data-auth="a1" authorization="Bearer abc" x-api-key="k1">hi</div>';
      const clean = sanitizeOuterHtmlSnippet(html);
      expect(clean).toContain('data-id="box-1"');
      expect(clean).not.toContain('t1');
      expect(clean).not.toContain('s1');
      expect(clean).not.toContain('Bearer abc');
      expect(clean).not.toContain('"k1"');
    });

    it('sanitizes src, href, poster, srcset, and inline style data/blob URLs', () => {
      const html = [
        '<a href="javascript:alert(1)">x</a>',
        '<video poster="blob:https://app.test/123"></video>',
        '<img src="https://u:p@cdn.test/a.png?sig=1" srcset="data:image/png;base64,AAA 1x, https://cdn.test/b.png 2x" />',
        '<div style="background-image: url(data:image/png;base64,BBBB)"></div>',
      ].join('');

      const clean = sanitizeOuterHtmlSnippet(html);
      expect(clean).not.toContain('javascript:');
      expect(clean).not.toContain('blob:');
      expect(clean).not.toContain('u:p@');
      expect(clean).not.toContain('base64,AAA');
      expect(clean).not.toContain('base64,BBBB');
      expect(clean).toContain('https://cdn.test/a.png');
      expect(clean).toContain('https://cdn.test/b.png 2x');
    });

    it('truncates cleanly to maxBytes respecting UTF-8 byte boundaries and surrogate pairs', () => {
      const html = `<div>${'🚀'.repeat(40)}</div>`;
      const clean = sanitizeOuterHtmlSnippet(html, 32);
      expect(Buffer.byteLength(clean, 'utf8')).toBeLessThanOrEqual(32);
      expect(clean.endsWith('...')).toBe(true);
      // Must not leave an unpaired high surrogate before '...'
      const beforeEllipsis = clean.slice(0, -3);
      expect(/[\uD800-\uDBFF]$/.test(beforeEllipsis)).toBe(false);
    });
  });

  describe('sanitizeTracePayload', () => {
    it('preserves primitives, redacts secret keys, and preserves non-secret keys like author/translationKey', () => {
      expect(sanitizeTracePayload(null)).toBeNull();
      expect(sanitizeTracePayload(undefined)).toBeUndefined();
      expect(sanitizeTracePayload(42)).toBe(42);
      expect(sanitizeTracePayload(true)).toBe(true);

      const result = sanitizeTracePayload({
        nodeId: 'hero-1',
        author: 'Ada',
        translationKey: 'hero.title',
        key: 'backgroundColor',
        token: 't',
        accessToken: 'at',
        secret: 's',
        password: 'p',
        passwd: 'pw',
        apiKey: 'ak',
        api_key: 'ak2',
        authorization: 'Bearer xyz',
        auth: 'basic',
        cookie: 'sid=1',
        session: 'sess',
        privateKey: 'pk',
        accessKey: 'ack',
      }) as Record<string, unknown>;

      expect(result.nodeId).toBe('hero-1');
      expect(result.author).toBe('Ada');
      expect(result.translationKey).toBe('hero.title');
      expect(result.key).toBe('backgroundColor');
      for (const secretKey of [
        'token',
        'accessToken',
        'secret',
        'password',
        'passwd',
        'apiKey',
        'api_key',
        'authorization',
        'auth',
        'cookie',
        'session',
        'privateKey',
        'accessKey',
      ]) {
        expect(result[secretKey]).toBe('[redacted]');
      }
    });

    it('redacts embedded data: and blob: URIs in strings and nested structures', () => {
      const out = sanitizeTracePayload({
        msg: 'loaded data:image/png;base64,AAAA and blob:https://app.test/999',
        list: ['data:text/plain,hello', 'ok'],
      }) as { msg: string; list: string[] };

      expect(out.msg).not.toContain('base64,AAAA');
      expect(out.msg).not.toContain('blob:https://app.test/999');
      expect(out.msg).toContain('[redacted]');
      expect(out.list).toEqual(['[redacted]', 'ok']);
    });

    it('handles circular references, DAGs, Error, Map, Set, and HTMLElement safely', () => {
      const circularObj: Record<string, unknown> = { name: 'node' };
      circularObj.self = circularObj;
      const circularArr: unknown[] = [1];
      circularArr.push(circularArr);

      const shared = { count: 2 };
      const err = new Error('failed with data:image/png;base64,AAA');
      const map = new Map<string, unknown>([
        ['nodeId', 'card-1'],
        ['secret', 'top-secret'],
      ]);
      const set = new Set<unknown>(['ok', 'blob:https://x.test/1']);
      const el = document.createElement('button');
      el.setAttribute('data-node-id', 'btn-1');

      const out = sanitizeTracePayload({
        circularObj,
        circularArr,
        dagA: shared,
        dagB: shared,
        err,
        map,
        set,
        el,
      }) as Record<string, any>;

      expect(out.circularObj.name).toBe('node');
      expect(out.circularObj.self).toBe('[Circular]');
      expect(out.circularArr[0]).toBe(1);
      expect(out.circularArr[1]).toBe('[Circular]');
      expect(out.dagA).toEqual({ count: 2 });
      expect(out.dagB).toEqual({ count: 2 });
      expect(out.err.name).toBe('Error');
      expect(out.err.message).toContain('[redacted]');
      expect(out.err.message).not.toContain('base64,AAA');
      expect(out.map).toEqual({ nodeId: 'card-1', secret: '[redacted]' });
      expect(out.set).toEqual(['ok', '[redacted]']);
      expect(out.el).toBe('<button data-node-id="btn-1">');
    });
  });

  describe('DebugTrace snapshot & warn ferry', () => {
    const prevEnabled = trace.enabled;
    const origParent = window.parent;

    beforeEach(() => {
      trace.enabled = true;
      trace.clear();
    });

    afterEach(() => {
      trace.enabled = prevEnabled;
      trace.clear();
      Object.defineProperty(window, 'parent', { value: origParent, configurable: true });
      vi.restoreAllMocks();
    });

    it('sanitizes trace snapshots on flat fast path and nested objects', () => {
      trace.action('flat-fast-path', { nodeId: 'hero', token: 'secret-tok', uri: 'data:image/png;base64,AAAA' });
      trace.action('nested-path', { nested: { apiKey: 'k1', items: ['blob:https://a.test/1'] } });

      const entries = trace.getEntries();
      expect(entries).toHaveLength(2);
      expect(entries[0].data).toEqual({ nodeId: 'hero', token: '[redacted]', uri: '[redacted]' });
      expect(entries[1].data).toEqual({ nested: { apiKey: '[redacted]', items: ['[redacted]'] } });
    });

    it('ferries warn events from iframe to parent with sanitized payload', () => {
      const postMessage = vi.fn();
      Object.defineProperty(window, 'parent', {
        value: { postMessage },
        configurable: true,
      });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      trace.warn('sandbox:retry', { apiKey: 'secret-key', attempt: 1, msg: 'data:image/png;base64,ZZZ' });

      expect(warnSpy).toHaveBeenCalledWith('[sandbox:retry]', {
        apiKey: '[redacted]',
        attempt: 1,
        msg: '[redacted]',
      });
      expect(postMessage).toHaveBeenCalledWith(
        {
          __sandbox: true,
          payload: {
            type: 'traceEvent',
            traceType: 'warn',
            category: 'sandbox:retry',
            data: {
              apiKey: '[redacted]',
              attempt: 1,
              msg: '[redacted]',
            },
          },
        },
        '*',
      );
    });

    it('sanitizes console.error output and recorded error message/stack on Error and object payloads', () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const err = new Error('auth failed with Bearer eyJhbGciOiJIUzI1NiJ9.abcdef1234567890 and data:image/png;base64,AAA');
      (err as unknown as Record<string, unknown>).token = 'raw-secret-tok';
      err.stack = 'Error: auth failed\n    at https://u:p@example.com/app.js:10:2\n    at data:text/javascript,secret';

      trace.error('api:call', err);

      expect(errSpy).toHaveBeenCalledTimes(1);
      const [prefix, loggedMsg, loggedErr] = errSpy.mock.calls[0];
      expect(prefix).toBe('[api:call]');
      expect(String(loggedMsg)).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(String(loggedMsg)).not.toContain('base64,AAA');
      expect(String(loggedMsg)).toContain('[redacted]');
      expect(JSON.stringify(loggedErr)).not.toContain('raw-secret-tok');
      expect(JSON.stringify(loggedErr)).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(JSON.stringify(loggedErr)).not.toContain('base64,AAA');

      const entries = trace.getByType('error');
      expect(entries).toHaveLength(1);
      expect(entries[0].data.message).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(entries[0].data.message).toContain('[redacted]');
      expect(JSON.stringify(entries[0].data.stack)).not.toContain('u:p@');
    });

    it('preserves accurate before/after diffing on >512-char code strings while still redacting secrets/URIs', () => {
      const paddingLines = Array.from({ length: 18 }, (_, i) => `const line${i} = "padding-value-${i}-0123456789abcdef";`);
      const codeBefore = [
        ...paddingLines,
        'const avatar = "data:image/png;base64,SECRET_IMAGE_BYTES";',
        'const label = "Old CTA Text";',
      ].join('\n');
      expect(codeBefore.length).toBeGreaterThan(700);

      // (a) Identical >512-char strings report changed: false and no bogus diff
      trace.before('code-same', codeBefore);
      trace.after('code-same', codeBefore);

      // (b) Edits past char 512 are detected accurately without leaking data: URIs
      const codeAfter = [
        ...paddingLines,
        'const avatar = "data:image/png;base64,SECRET_IMAGE_BYTES";',
        'const label = "New CTA Text";',
      ].join('\n');
      trace.before('code-edit', codeBefore);
      trace.after('code-edit', codeAfter);

      const entries = trace.getByType('after');
      expect(entries).toHaveLength(2);
      expect(entries[0].data.changed).toBe(false);
      expect(entries[0].data.diff).toBeNull();

      expect(entries[1].data.changed).toBe(true);
      expect(entries[1].data.diff).toContain('Line 20:');
      expect(entries[1].data.diff).toContain('Old CTA Text');
      expect(entries[1].data.diff).toContain('New CTA Text');
      expect(JSON.stringify(entries[1].data)).not.toContain('SECRET_IMAGE_BYTES');
    });
  });
});
