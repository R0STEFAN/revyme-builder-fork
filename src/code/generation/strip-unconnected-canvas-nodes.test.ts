import { describe, expect, it } from 'vitest';
import { stripUnconnectedCanvasNodesInCode } from './strip-unconnected-canvas-nodes';
import { prepareSiteFiles } from '../project/source-export';

describe('stripUnconnectedCanvasNodesInCode', () => {
  it('removes unconnected const canvasNodes while preserving slot-connected const cn_*', () => {
    const input = `'use client';
import React from 'react';
import Marquee from '@/components/Marquee';
import MarqueeCard from '@/components/MarqueeCard';
import UnusedDraftCard from '@/components/UnusedDraftCard';

export default function Page() {
  return (
    <div data-id="root" style={{ position: 'relative', width: '100%' }}>
      <Marquee data-id="mq-1">{cn_mq_card_1}</Marquee>
    </div>
  );
}

const cn_mq_card_1 = (
  <MarqueeCard data-id="mq-card-1" data-canvas-node="true" title="Live Card" style={{ left: '-1400px', top: '200px' }} />
);

const canvasNodes = (
  <>
    <div data-id="frame-mx30r6z4-1" data-name="Rows" data-canvas-node="true" style={{ position: 'absolute', left: '-1635px', top: '-1130px' }}>
      <p data-id="frame-mx30r8zs-2" data-name="Text">ваівіпвіпв</p>
      <UnusedDraftCard data-id="draft-card" />
    </div>
  </>
);
`;

    const out = stripUnconnectedCanvasNodesInCode(input);
    expect(out).toContain('cn_mq_card_1');
    expect(out).toContain('Live Card');
    expect(out).toContain("import Marquee from '@/components/Marquee'");
    expect(out).toContain("import MarqueeCard from '@/components/MarqueeCard'");
    expect(out).not.toContain('const canvasNodes');
    expect(out).not.toContain('frame-mx30r6z4-1');
    expect(out).not.toContain('ваівіпвіпв');
    expect(out).not.toContain('UnusedDraftCard');
  });

  it('removes unreferenced top-level data-canvas-node consts and preserves referenced ones', () => {
    const input = `'use client';
export default function Page() {
  return <div data-id="root">{cn_used}</div>;
}
const cn_used = <div data-id="used-1" data-canvas-node="true">Keep me</div>;
const cn_unused = <div data-id="unused-1" data-canvas-node="true">Drop me</div>;
`;
    const out = stripUnconnectedCanvasNodesInCode(input);
    expect(out).toContain('cn_used');
    expect(out).toContain('Keep me');
    expect(out).not.toContain('cn_unused');
    expect(out).not.toContain('Drop me');
  });

  it('removes unconnected data-canvas-node="true" siblings from a returned JSXFragment', () => {
    const input = `'use client';
export default function Page() {
  return (
    <>
      <div data-id="root" style={{ position: 'relative' }}>
        <h1 data-id="h1">Live Title</h1>
      </div>
      <div data-id="draft-box" data-canvas-node="true" style={{ position: 'absolute', left: '-500px' }}>
        <p data-id="draft-text">Draft only</p>
      </div>
    </>
  );
}
`;
    const out = stripUnconnectedCanvasNodesInCode(input);
    expect(out).toContain('Live Title');
    expect(out).not.toContain('draft-box');
    expect(out).not.toContain('Draft only');
  });

  it('cleans @media rules for removed canvas node IDs without altering unrelated @media rules', () => {
    const input = `'use client';
export default function Page() {
  return <div data-id="root">
    <style>{\`
      @media (max-width: 810px) {
        [data-id="root"] { padding: 16px !important; }
        [data-id="draft-1"] { display: none !important; }
      }
      @media (max-width: 390px) {
        [data-id="draft-child"] { font-size: 12px !important; }
      }
    \`}</style>
    <p data-id="p-1">Hello</p>
  </div>;
}
const canvasNodes = <>
  <div data-id="draft-1" data-canvas-node="true"><span data-id="draft-child">Hi</span></div>
</>;
`;
    const out = stripUnconnectedCanvasNodesInCode(input);
    expect(out).toContain('[data-id="root"] { padding: 16px !important; }');
    expect(out).not.toContain('draft-1');
    expect(out).not.toContain('draft-child');
    expect(out).not.toContain('@media (max-width: 390px)');
  });

  it('prunes named imports cleanly when default import stays used', () => {
    const input = `'use client';
import MainWidget, { DraftHelper } from './widgets';
export default function Page() {
  return <div data-id="root"><MainWidget /></div>;
}
const canvasNodes = <><DraftHelper data-id="dh-1" data-canvas-node="true" /></>;
`;
    const out = stripUnconnectedCanvasNodesInCode(input);
    expect(out).toContain("import MainWidget from './widgets';");
    expect(out).not.toContain('DraftHelper');
    expect(out).not.toContain('canvasNodes');
  });

  it('runs automatically inside prepareSiteFiles for pages and components', () => {
    const prepared = prepareSiteFiles({
      'app/page.tsx': "import PageClient from './page.client';\nexport default function Page() { return <PageClient />; }\n",
      'app/page.client.tsx': `'use client';
import React from 'react';
export default function Page() {
  return <div data-id="root" style={{ position: 'relative' }}><p data-id="p1">Live</p></div>;
}
const canvasNodes = <>
  <div data-id="offscreen-1" data-canvas-node="true" style={{ position: 'absolute', left: '-1200px' }}>Scratchpad</div>
</>;
`,
      'components/Card.tsx': `'use client';
export default function Card() {
  return <div data-id="card-root">Card</div>;
}
const canvasNodes = <>
  <div data-id="card-draft" data-canvas-node="true">Draft Note</div>
</>;
`,
    });

    expect(prepared['app/page.client.tsx']).toContain('Live');
    expect(prepared['app/page.client.tsx']).not.toContain('offscreen-1');
    expect(prepared['app/page.client.tsx']).not.toContain('Scratchpad');
    expect(prepared['components/Card.tsx']).toContain('Card');
    expect(prepared['components/Card.tsx']).not.toContain('card-draft');
  });

  it('preserves chained slot connections reaching the page (heading -> off-page component -> page component)', () => {
    const input = `'use client';
import OuterBox from '@/components/OuterBox';
import InnerCard from '@/components/InnerCard';

export default function Page() {
  return (
    <div data-id="root">
      <OuterBox data-id="outer-on-page">{cn_inner_card}</OuterBox>
    </div>
  );
}

const cn_inner_card = (
  <InnerCard data-id="inner-card" data-canvas-node="true">{cn_heading}</InnerCard>
);
const cn_heading = (
  <h2 data-id="chain-heading" data-canvas-node="true">Connected Heading</h2>
);
`;
    const out = stripUnconnectedCanvasNodesInCode(input);
    expect(out).toContain('cn_inner_card');
    expect(out).toContain('cn_heading');
    expect(out).toContain('Connected Heading');
  });

  it('prunes an entire disconnected chain (heading -> off-page component not connected to the page)', () => {
    const input = `'use client';
import LiveBox from '@/components/LiveBox';
import UnusedCard from '@/components/UnusedCard';

export default function Page() {
  return (
    <div data-id="root">
      <LiveBox data-id="live-1" />
    </div>
  );
}

const cn_unused_card = (
  <UnusedCard data-id="unused-card" data-canvas-node="true">{cn_dead_heading}</UnusedCard>
);
const cn_dead_heading = (
  <h2 data-id="dead-heading" data-canvas-node="true">Never Shown</h2>
);
const canvasNodes = (
  <>
    <div data-id="canvas-wrap" data-canvas-node="true">{cn_also_dead}</div>
  </>
);
const cn_also_dead = (
  <p data-id="also-dead" data-canvas-node="true">Also Dead</p>
);
`;
    const out = stripUnconnectedCanvasNodesInCode(input);
    expect(out).toContain('LiveBox');
    expect(out).not.toContain('cn_unused_card');
    expect(out).not.toContain('cn_dead_heading');
    expect(out).not.toContain('Never Shown');
    expect(out).not.toContain('UnusedCard');
    expect(out).not.toContain('canvasNodes');
    expect(out).not.toContain('cn_also_dead');
    expect(out).not.toContain('Also Dead');
  });
});
