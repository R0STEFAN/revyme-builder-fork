// packages/automation-core/test/capabilities/T24-observe-audit-viewports.test.ts
//
// Multi-viewport defaults for observe.audit / observe.screenshot (Phase 2):
// with no viewport argument the operations cover EVERY viewport of the page
// (desktop, tablet, mobile), so a layout that only breaks at 390px raises a
// finding. An explicitly named viewport keeps the single-viewport contract.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createSnapshot, createOperationContext } from '../../src/session';
import {
  listAuditableViewports,
  observeAuditOperation,
  observeScreenshotOperation,
  AUDIT_FINDINGS_CAP,
} from '../../src/operations/observe';
import type { Snapshot } from '../../src/contracts';
import { setActiveBridge, resetActiveBridge, type CanvasBridge } from '@/canvas/canvas-bridge';

// ─── Fixtures ────────────────────────────────────────────────────────────────

/** The editor's start-model ladder: a breakpoint's `width` is the END of its
 *  band, `designWidth` the width its tile is DRAWN at. */
const START_MODEL_CANVAS = `/** @canvas { "viewports": [
  { "id": "desktop", "label": "Desktop", "width": 1200, "isPrimary": true, "order": 0 },
  { "id": "tablet", "label": "Tablet", "width": 1199, "designWidth": 810, "isPrimary": false, "order": 1 },
  { "id": "mobile", "label": "Mobile", "width": 809, "designWidth": 390, "isPrimary": false, "order": 2 }
], "positions": { "desktop": { "x": 0, "y": 0 } } } */
`;

/** `wide` is 600px: it fits the desktop and tablet tiles and pours off the
 *  390px phone tile. */
const PAGE_BODY = `export default function Page() {
  return (
    <div data-id="root" style={{ width: '100%', minHeight: '100vh', display: 'flex', flexDirection: 'column', gap: '24px' }}>
      <h1 data-id="title" style={{ fontSize: '32px', color: '#111827' }}>Revyme Studio</h1>
      <div data-id="wide" style={{ width: '600px', height: '50px', backgroundColor: '#f9fafb' }} />
    </div>
  );
}
`;

const START_MODEL_PAGE = `'use client';
${START_MODEL_CANVAS}${PAGE_BODY}`;

/** The same page with a responsive override on `wide` for the mobile band
 *  (the band is keyed by the band END — 809 — the way the builder writes it). */
const PAGE_WITH_MOBILE_OVERRIDE = `'use client';
${START_MODEL_CANVAS}export default function Page() {
  return (
    <div data-id="root" style={{ width: '100%', minHeight: '100vh', display: 'flex', flexDirection: 'column', gap: '24px' }}>
      <style>{\`
        @media (max-width: 809px) {
          [data-id="wide"] { width: 100% !important; }
        }
      \`}</style>
      <h1 data-id="title" style={{ fontSize: '32px', color: '#111827' }}>Revyme Studio</h1>
      <div data-id="wide" style={{ width: '600px', height: '50px', backgroundColor: '#f9fafb' }} />
    </div>
  );
}
`;

const NO_CANVAS_PAGE = `'use client';
${PAGE_BODY}`;

// ─── Mock Canvas Bridge ──────────────────────────────────────────────────────

/** Serves the sync rect / computed caches per viewport, keyed
 *  `<vpPrefix><nodeId>` exactly like the real PostMessage bridge
 *  ('' for desktop, 'mobile-' / 'tablet-' for the replicas). */
class FakeBridge implements CanvasBridge {
  private rects = new Map<string, DOMRect>();
  private styles = new Map<string, Record<string, string>>();

  setNode(nodeId: string, vpId: string, rect: { x: number; y: number; width: number; height: number }, styles: Record<string, string> = {}) {
    const key = `${vpId && vpId !== 'desktop' ? vpId + '-' : ''}${nodeId}`;
    this.rects.set(key, {
      x: rect.x, y: rect.y, width: rect.width, height: rect.height,
      left: rect.x, top: rect.y, right: rect.x + rect.width, bottom: rect.y + rect.height,
      toJSON: () => ({}),
    } as DOMRect);
    this.styles.set(key, styles);
  }

  getRect(nodeId: string, vpPrefix: string): DOMRect | null { return this.rects.get(`${vpPrefix}${nodeId}`) ?? null; }
  getRectInViewportSpace(nodeId: string, vpPrefix: string): DOMRect | null { return this.getRect(nodeId, vpPrefix); }
  getComputedValue(nodeId: string, vpPrefix: string, prop: string): string { return this.styles.get(`${vpPrefix}${nodeId}`)?.[prop] ?? ''; }
  getComputedValues(nodeId: string, vpPrefix: string, props: string[]): Record<string, string> {
    const s = this.styles.get(`${vpPrefix}${nodeId}`) ?? {};
    const out: Record<string, string> = {};
    for (const p of props) if (s[p] !== undefined) out[p] = s[p];
    return out;
  }
  getChildRects(): Array<{ id: string; rect: DOMRect }> { return []; }
  getContainerRect(): DOMRect | null { return null; }
  getElementIdsAtPoint(): string[] { return []; }
  patchStyles(): void {}
  patchAttrsAndStyles(): void {}
  setInnerHTML(): void {}
  setAttribute(): void {}
  injectCSS(): void {}
  removeCSS(): void {}
  getIframeDocument(): Document | null { return null; }
  loadFontInIframe(): void {}
}

type Rect = { x: number; y: number; width: number; height: number };

/** Measure the fixture page at one tile width: the frame spans the tile,
 *  `wide` keeps its 600px. */
function measureViewport(bridge: FakeBridge, vpId: string, tileWidth: number): void {
  const frame: Rect = { x: 0, y: 0, width: tileWidth, height: 600 };
  const title: Rect = { x: 0, y: 0, width: 300, height: 40 };
  const wide: Rect = { x: 0, y: 64, width: 600, height: 50 };
  bridge.setNode('root', vpId, frame, { display: 'flex', flexDirection: 'column' });
  bridge.setNode('title', vpId, title, { fontSize: '32px', color: '#111827', backgroundColor: '#ffffff' });
  bridge.setNode('wide', vpId, wide, { width: '600px' });
}

function snapshotOf(code: string): Snapshot {
  return createSnapshot({ projectId: 'test-project', branchId: 'main' }, 3, { 'app/page.client.tsx': code });
}

const HINT = 'Responsive coverage:';

describe('listAuditableViewports — the page\'s auditable viewports at their DRAWN width', () => {
  it('lists every declared viewport, a start-model breakpoint at its design width', () => {
    expect(listAuditableViewports(START_MODEL_PAGE)).toEqual([
      { id: 'desktop', width: 1200 },
      { id: 'tablet', width: 810 },
      { id: 'mobile', width: 390 },
    ]);
  });

  it('uses the declared width when a viewport has no design width', () => {
    const legacy = `/** @canvas { "viewports": [ { "id": "desktop", "width": 1200 }, { "id": "mobile", "width": 375 } ] } */ export default function Page() { return <div data-id="root" />; }`;
    expect(listAuditableViewports(legacy)).toEqual([
      { id: 'desktop', width: 1200 },
      { id: 'mobile', width: 375 },
    ]);
  });

  it('falls back to the default ladder (1200 / 810 / 390) when the page declares no @canvas block', () => {
    expect(listAuditableViewports(NO_CANVAS_PAGE)).toEqual([
      { id: 'desktop', width: 1200 },
      { id: 'tablet', width: 810 },
      { id: 'mobile', width: 390 },
    ]);
  });

  it('skips a hidden tile — it is never rendered, so it can never be measured', () => {
    const hidden = `/** @canvas { "viewports": [ { "id": "desktop", "width": 1200 }, { "id": "mobile", "width": 809, "designWidth": 390, "hidden": true } ] } */ export default function Page() { return <div data-id="root" />; }`;
    expect(listAuditableViewports(hidden).map((v) => v.id)).toEqual(['desktop']);
  });
});

describe('observe.audit — the default is every viewport of the page', () => {
  let bridge: FakeBridge;
  const context = createOperationContext();

  beforeEach(() => {
    bridge = new FakeBridge();
    setActiveBridge(bridge);
    measureViewport(bridge, 'desktop', 1200);
    measureViewport(bridge, 'tablet', 810);
    measureViewport(bridge, 'mobile', 390);
  });

  afterEach(() => {
    resetActiveBridge();
  });

  it('audits desktop, tablet and mobile and prefixes the finding that exists only on the narrow viewport', async () => {
    const result = await observeAuditOperation.execute(snapshotOf(START_MODEL_PAGE), {}, context);

    expect(result.viewports?.map((v) => v.viewport)).toEqual(['desktop', 'tablet', 'mobile']);
    expect(result.viewports?.map((v) => v.viewportWidth)).toEqual([1200, 810, 390]);
    expect(result.viewports?.map((v) => v.status)).toEqual(['ready', 'ready', 'ready']);
    expect(result.status).toBe('ready');
    // Desktop and tablet are clean; the 600px box only leaves the phone tile.
    expect(result.viewports?.[0].clean).toBe(true);
    expect(result.viewports?.[0].findings).toEqual([]);
    expect(result.viewports?.[1].clean).toBe(true);
    expect(result.viewports?.[2].clean).toBe(false);
    expect(result.viewports?.[2].totalFindings).toBe(2);

    // The aggregate mirrors the primary viewport and carries every viewport's findings.
    expect(result.viewport).toBe('desktop');
    expect(result.viewportWidth).toBe(1200);
    expect(result.totalFindings).toBe(2);
    expect(result.errors).toBe(1);
    expect(result.warnings).toBe(0);
    expect(result.clean).toBe(false);
    expect(result.passed).toBe(false);
    expect(result.checked).toBe(9);
    expect(result.stats).toEqual({ nodesAudited: 9, contrastChecked: 0, touchTargetsChecked: 0, overflowChecked: 2 });

    const rules = result.findings.map((f) => f.rule).sort();
    expect(rules).toEqual(['OVERFLOW', 'SECTION_DEPASSE_VIEWPORT']);
    for (const finding of result.findings) {
      expect(finding.message.startsWith('[mobile 390px] ')).toBe(true);
      expect(finding.viewports).toEqual(['mobile']);
      // No @media override covers `wide` at 390px → the hint names node + breakpoint.
      expect(finding.message).toContain(HINT);
      expect(finding.message).toContain('node "wide" at mobile 390px');
      expect(finding.message).toContain('responsive={{ mobile: { ...styles } }}');
      expect(finding.message).toContain('fragments.replace / fragments.insert');
      expect(finding.message).toContain('viewports.setOverride');
    }
    expect(result.violations).toEqual([result.findings.find((f) => f.rule === 'OVERFLOW')!.message]);
    expect(result.summary).toContain('Audited 3 viewports: desktop 1200px, tablet 810px, mobile 390px.');
    expect(result.summary).toContain('Found 2 design audit findings (1 errors, 0 warnings, 1 informational).');
  });

  it('lists a finding visible at every width ONCE, tagged with the viewports it was seen on and not prefixed', async () => {
    // A title contrast failure does not depend on the width.
    bridge.setNode('title', 'desktop', { x: 0, y: 0, width: 300, height: 40 }, { fontSize: '32px', color: '#eeeeee', backgroundColor: '#ffffff' });
    bridge.setNode('title', 'tablet', { x: 0, y: 0, width: 300, height: 40 }, { fontSize: '32px', color: '#eeeeee', backgroundColor: '#ffffff' });
    bridge.setNode('title', 'mobile', { x: 0, y: 0, width: 300, height: 40 }, { fontSize: '32px', color: '#eeeeee', backgroundColor: '#ffffff' });

    const result = await observeAuditOperation.execute(snapshotOf(START_MODEL_PAGE), {}, context);

    const contrast = result.findings.filter((f) => f.rule === 'CONTRAST');
    expect(contrast).toHaveLength(1);
    expect(contrast[0].message.startsWith('[')).toBe(false);
    expect(contrast[0].viewports).toEqual(['desktop', 'tablet', 'mobile']);
    // Still one per viewport in the per-viewport detail.
    expect(result.viewports?.map((v) => v.findings.filter((f) => f.rule === 'CONTRAST').length)).toEqual([1, 1, 1]);
    expect(result.totalFindings).toBe(5);
  });

  it('prefixes a finding that two secondary viewports share with both their labels', async () => {
    // The title only turns dim once the page is narrower than desktop.
    bridge.setNode('title', 'tablet', { x: 0, y: 0, width: 300, height: 40 }, { fontSize: '32px', color: '#eeeeee', backgroundColor: '#ffffff' });
    bridge.setNode('title', 'mobile', { x: 0, y: 0, width: 300, height: 40 }, { fontSize: '32px', color: '#eeeeee', backgroundColor: '#ffffff' });

    const result = await observeAuditOperation.execute(snapshotOf(START_MODEL_PAGE), {}, context);

    const contrast = result.findings.filter((f) => f.rule === 'CONTRAST');
    expect(contrast).toHaveLength(1);
    expect(contrast[0].message.startsWith('[tablet 810px, mobile 390px] title text contrast')).toBe(true);
    expect(contrast[0].viewports).toEqual(['tablet', 'mobile']);
  });

  it('withholds the coverage hint when a covering @media override already targets the node', async () => {
    const result = await observeAuditOperation.execute(snapshotOf(PAGE_WITH_MOBILE_OVERRIDE), {}, context);

    const mobileFindings = result.viewports?.[2].findings ?? [];
    expect(mobileFindings.length).toBeGreaterThan(0);
    expect(mobileFindings.some((f) => f.message.includes(HINT))).toBe(false);
  });

  it('names both siblings of an OVERLAP in the hint when neither has an override', async () => {
    const overlapPage = `'use client';
${START_MODEL_CANVAS}export default function Page() {
  return (
    <div data-id="root" style={{ display: 'flex', flexDirection: 'column' }}>
      <div data-id="box-a" style={{ width: '300px', height: '100px' }} />
      <div data-id="box-b" style={{ width: '300px', height: '100px' }} />
    </div>
  );
}`;
    const fresh = new FakeBridge();
    fresh.setNode('root', 'desktop', { x: 0, y: 0, width: 1200, height: 300 }, { display: 'flex' });
    fresh.setNode('box-a', 'desktop', { x: 0, y: 0, width: 300, height: 100 });
    fresh.setNode('box-b', 'desktop', { x: 0, y: 120, width: 300, height: 100 });
    fresh.setNode('root', 'tablet', { x: 0, y: 0, width: 810, height: 300 }, { display: 'flex' });
    fresh.setNode('box-a', 'tablet', { x: 0, y: 0, width: 300, height: 100 });
    fresh.setNode('box-b', 'tablet', { x: 0, y: 120, width: 300, height: 100 });
    fresh.setNode('root', 'mobile', { x: 0, y: 0, width: 390, height: 300 }, { display: 'flex' });
    fresh.setNode('box-a', 'mobile', { x: 0, y: 0, width: 300, height: 100 });
    fresh.setNode('box-b', 'mobile', { x: 50, y: 0, width: 300, height: 100 });
    setActiveBridge(fresh);

    const result = await observeAuditOperation.execute(snapshotOf(overlapPage), {}, context);

    expect(result.viewports?.map((v) => v.status)).toEqual(['ready', 'ready', 'ready']);
    const overlap = result.findings.find((f) => f.rule === 'OVERLAP');
    expect(overlap).toBeDefined();
    expect(overlap!.message).toContain('[mobile 390px] box-a overlaps box-b');
    expect(overlap!.message).toContain('node "box-a" / "box-b" at mobile 390px');
  });

  it('with an explicit viewport it returns exactly the single-viewport result — no viewports list, no prefix, no hint', async () => {
    const explicit = await observeAuditOperation.execute(snapshotOf(START_MODEL_PAGE), { viewport: 'mobile' }, context);

    expect(explicit.viewport).toBe('mobile');
    // The tile Mobile is DRAWN at, not the end of its band (809).
    expect(explicit.viewportWidth).toBe(390);
    expect(explicit.status).toBe('ready');
    expect(explicit.totalFindings).toBe(2);
    expect(explicit.errors).toBe(1);
    expect(explicit.clean).toBe(false);
    expect(explicit.findings.map((f) => f.rule).sort()).toEqual(['OVERFLOW', 'SECTION_DEPASSE_VIEWPORT']);
    for (const finding of explicit.findings) {
      expect(finding.message.startsWith('[')).toBe(false);
      expect(finding.message.includes(HINT)).toBe(false);
      expect(finding.viewports).toBeUndefined();
    }
    expect(explicit.violations[0]).toMatch(/^wide extends \d+px beyond parent root/);
    expect('viewports' in explicit).toBe(false);
    expect(explicit.summary).toBe('Found 2 design audit findings (1 errors, 0 warnings, 1 informational).');

    const desktop = await observeAuditOperation.execute(snapshotOf(START_MODEL_PAGE), { viewport: 'desktop' }, context);
    expect(desktop.viewportWidth).toBe(1200);
    expect(desktop.clean).toBe(true);
    expect(desktop.summary).toBe('No violations detected.');
    expect(desktop.stats).toEqual({ nodesAudited: 3, contrastChecked: 0, touchTargetsChecked: 0, overflowChecked: 0 });
    // The alias behaves the same.
    const byAlias = await observeAuditOperation.execute(snapshotOf(START_MODEL_PAGE), { vpId: 'mobile' }, context);
    expect(byAlias).toEqual(explicit);
  });

  it('viewports: ["mobile"] audits only mobile: the aggregate IS that viewport\'s result — no prefix, hint included', async () => {
    const onlyMobile = await observeAuditOperation.execute(snapshotOf(START_MODEL_PAGE), { viewports: ['mobile'] }, context);

    expect(onlyMobile.viewports).toHaveLength(1);
    const entry = onlyMobile.viewports![0];
    const { viewports: _viewports, ...aggregate } = onlyMobile;
    expect(aggregate).toEqual({ ...entry, passed: entry.clean });
    expect(aggregate.viewport).toBe('mobile');
    expect(aggregate.totalFindings).toBe(2);
    expect(aggregate.findings.every((f) => !f.message.startsWith('['))).toBe(true);
    // The single-viewport pass still explains the missing breakpoint override.
    expect(entry.findings.every((f) => f.message.includes(HINT))).toBe(true);
  });

  it('viewports: ["mobile","desktop"] keeps the requested order — the first named viewport is the primary one', async () => {
    const result = await observeAuditOperation.execute(snapshotOf(START_MODEL_PAGE), { viewports: ['mobile', 'desktop'] }, context);

    expect(result.viewports?.map((v) => v.viewport)).toEqual(['mobile', 'desktop']);
    expect(result.viewport).toBe('mobile');
    expect(result.viewportWidth).toBe(390);
    // Mobile is primary here: its findings read verbatim.
    expect(result.findings.every((f) => !f.message.startsWith('['))).toBe(true);
  });

  it('allViewports: true is the same as the default, and "all" expands too', async () => {
    const snapshot = snapshotOf(START_MODEL_PAGE);
    const byDefault = await observeAuditOperation.execute(snapshot, {}, context);
    const byFlag = await observeAuditOperation.execute(snapshot, { allViewports: true }, context);
    const byAll = await observeAuditOperation.execute(snapshot, { viewports: ['all'] }, context);
    expect(byFlag).toEqual(byDefault);
    expect(byAll).toEqual(byDefault);
  });

  it('falls back to the default three viewports for a page that declares no @canvas block', async () => {
    const result = await observeAuditOperation.execute(snapshotOf(NO_CANVAS_PAGE), {}, context);

    expect(result.viewports?.map((v) => [v.viewport, v.viewportWidth])).toEqual([
      ['desktop', 1200],
      ['tablet', 810],
      ['mobile', 390],
    ]);
    expect(result.viewports?.every((v) => v.status === 'ready')).toBe(true);
  });

  it('reports a viewport that could not be measured as pending without hiding the others\' findings', async () => {
    // Tablet has no cached rects: its verdict is pending, the rest still report.
    const noTablet = new FakeBridge();
    measureViewport(noTablet, 'desktop', 1200);
    measureViewport(noTablet, 'mobile', 390);
    setActiveBridge(noTablet);

    const result = await observeAuditOperation.execute(snapshotOf(START_MODEL_PAGE), {}, context);

    expect(result.viewports?.map((v) => v.status)).toEqual(['ready', 'pending', 'ready']);
    expect(result.status).toBe('pending');
    expect(result.summary).toContain('1 viewport(s) not ready: tablet 810px pending (');
    expect(result.clean).toBe(false);
    expect(result.findings.map((f) => f.rule)).toContain('OVERFLOW');
    expect(result.totalFindings).toBe(3);
  });

  it('an unknown viewport id in `viewports` is reported unavailable and never aborts the others', async () => {
    const result = await observeAuditOperation.execute(snapshotOf(START_MODEL_PAGE), { viewports: ['desktop', 'watch'] }, context);

    expect(result.viewports?.map((v) => [v.viewport, v.status])).toEqual([
      ['desktop', 'ready'],
      ['watch', 'unavailable'],
    ]);
    expect(result.viewports?.[1].viewportWidth).toBeNull();
    expect(result.viewports?.[1].summary).toContain('Unknown viewport "watch"');
    expect(result.status).toBe('unavailable');
  });

  it('a failure of one viewport\'s measurement is recorded as that viewport\'s error; the others are still audited', async () => {
    const auditNodes = (vpId: string) => [
      { id: 'root', parentId: null, children: ['title', 'wide'], text: '', rect: { x: 0, y: 0, width: vpId === 'mobile' ? 390 : 1200, height: 600 }, computed: { display: 'flex' } },
      { id: 'title', parentId: 'root', children: [], text: 'Revyme Studio', rect: { x: 0, y: 0, width: 300, height: 40 }, computed: { fontSize: '32px', color: '#111827', backgroundColor: '#ffffff' } },
      { id: 'wide', parentId: 'root', children: [], text: '', rect: { x: 0, y: 64, width: 600, height: 50 }, computed: { width: '600px' } },
    ];
    const epoch = { renderSeq: 2, projectVersionAtFill: 3, projectVersionNow: 3, stale: false, withRect: 3, total: 3, unmeasured: [], unmeasuredTotal: 0 };
    const getSnapshot = vi.fn(async ({ viewport }: { viewport: string }) => {
      if (viewport === 'tablet') {
        // A malformed epoch from the Builder tab — the layout pass cannot run.
        return { status: 'pending' as const, nodes: auditNodes(viewport), epoch: { ...epoch, unmeasured: undefined } };
      }
      return { status: 'ready' as const, nodes: auditNodes(viewport), epoch };
    });
    const adapterContext = createOperationContext({ adapters: { auditSnapshotService: { getSnapshot } } });

    const result = await observeAuditOperation.execute(snapshotOf(START_MODEL_PAGE), {}, adapterContext);

    expect(getSnapshot).toHaveBeenCalledTimes(3);
    expect(result.viewports?.map((v) => [v.viewport, v.status])).toEqual([
      ['desktop', 'ready'],
      ['tablet', 'error'],
      ['mobile', 'ready'],
    ]);
    expect(result.viewports?.[1].summary).toMatch(/^Audit failed: /);
    expect(result.status).toBe('error');
    expect(result.findings.map((f) => f.rule).sort()).toEqual(['OVERFLOW', 'SECTION_DEPASSE_VIEWPORT']);
    expect(result.findings[0].message.startsWith('[mobile 390px] ')).toBe(true);
  });

  it('caps the aggregate findings list and says how many were dropped', async () => {
    const dimPage = (count: number) => {
      const nodes = Array.from({ length: count }, (_, i) => `      <p data-id="dim-${i}" style={{ color: '#eeeeee' }}>Dim ${i}</p>`).join('\n');
      return `'use client';
${START_MODEL_CANVAS}export default function Page() {
  return (
    <div data-id="root" style={{ display: 'flex', flexDirection: 'column' }}>
${nodes}
    </div>
  );
}`;
    };
    const measure = (count: number) => {
      for (const vpId of ['desktop', 'tablet', 'mobile']) {
        bridge.setNode('root', vpId, { x: 0, y: 0, width: 390, height: count * 20 + 40 }, { display: 'flex' });
        for (let i = 0; i < count; i++) {
          bridge.setNode(`dim-${i}`, vpId, { x: 0, y: i * 20, width: 100, height: 18 }, { color: '#eeeeee', backgroundColor: '#ffffff' });
        }
      }
    };

    // 30 contrast findings at every width fold into 30 — under the cap.
    measure(30);
    const under = await observeAuditOperation.execute(snapshotOf(dimPage(30)), {}, context);
    expect(under.totalFindings).toBe(90);
    expect(under.findings).toHaveLength(30);
    expect(under.findingsDropped).toBeUndefined();
    expect(under.summary).not.toContain('not listed');

    // 50 per viewport: the aggregate is cut at the cap and the drop is counted.
    measure(50);
    const over = await observeAuditOperation.execute(snapshotOf(dimPage(50)), {}, context);
    expect(over.totalFindings).toBe(150);
    expect(over.findings).toHaveLength(AUDIT_FINDINGS_CAP);
    expect(over.findingsDropped).toBe(10);
    expect(over.summary).toContain('10 more finding(s) not listed');
    expect(over.violations).toHaveLength(AUDIT_FINDINGS_CAP);
    // The per-viewport detail is capped the same way.
    expect(over.viewports?.every((v) => v.findings.length === AUDIT_FINDINGS_CAP && v.findingsDropped === 10)).toBe(true);
  });
});

describe('observe.screenshot — the default is every viewport of the page', () => {
  const captureScreenshot = vi.fn(async ({ viewport }: { viewport: string }) => ({
    available: true,
    status: 'ready',
    dataUrl: `data:image/png;base64,${viewport}`,
    width: viewport === 'mobile' ? 390 : viewport === 'tablet' ? 810 : 1200,
    height: 800,
  }));
  const adapterContext = createOperationContext({ adapters: { screenshotService: { captureScreenshot } } });

  beforeEach(() => {
    captureScreenshot.mockClear();
  });

  it('captures the page\'s viewports (desktop, tablet, mobile) when no viewport is given', async () => {
    const result = await observeScreenshotOperation.execute(snapshotOf(START_MODEL_PAGE), {}, adapterContext);

    expect(captureScreenshot.mock.calls.map((call) => call[0].viewport)).toEqual(['desktop', 'tablet', 'mobile']);
    expect(result.results.map((r) => r.viewport)).toEqual(['desktop', 'tablet', 'mobile']);
    expect(result.primary.viewport).toBe('desktop');
    expect(result.available).toBe(true);
  });

  it('viewports: ["all"] expands to every viewport of the page', async () => {
    const result = await observeScreenshotOperation.execute(snapshotOf(START_MODEL_PAGE), { viewports: ['all'] }, adapterContext);

    expect(result.results.map((r) => r.viewport)).toEqual(['desktop', 'tablet', 'mobile']);
  });

  it('an explicit viewport stays a strict single capture', async () => {
    const result = await observeScreenshotOperation.execute(snapshotOf(START_MODEL_PAGE), { viewport: 'desktop' }, adapterContext);

    expect(captureScreenshot).toHaveBeenCalledTimes(1);
    expect(result.results.map((r) => r.viewport)).toEqual(['desktop']);
  });

  it('viewports: ["mobile"] captures only the named viewport', async () => {
    const result = await observeScreenshotOperation.execute(snapshotOf(START_MODEL_PAGE), { viewports: ['mobile'] }, adapterContext);

    expect(result.results.map((r) => r.viewport)).toEqual(['mobile']);
    expect(result.primary.viewport).toBe('mobile');
  });

  it('falls back to the default three viewports for a page without an @canvas block', async () => {
    await observeScreenshotOperation.execute(snapshotOf(NO_CANVAS_PAGE), {}, adapterContext);

    expect(captureScreenshot.mock.calls.map((call) => call[0].viewport)).toEqual(['desktop', 'tablet', 'mobile']);
  });
});
