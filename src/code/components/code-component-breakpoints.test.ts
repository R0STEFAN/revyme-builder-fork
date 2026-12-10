import { describe, it, expect } from 'vitest';
import { parseCssClassRules } from '@/code/parsing/css-rules-parser';
import { detectCodeComponentBreakpoints } from './code-component-breakpoints';

describe('detectCodeComponentBreakpoints', () => {
  it('detects breakpoints from both component <style> and used globals.css classes', () => {
    const code = `
export default function InteractiveArchive() {
  return (
    <section>
      <style>{\`
        @keyframes pulse { 0% { opacity: 0; } 100% { opacity: 1; } }
        @media (max-width: 960px) { .wrap { padding: 16px; } }
        @media (min-width: 1024px) { .wrap { gap: 32px; } }
        @media (max-width: 680px) { [data-id="card-1"] { padding: 12px !important; } }
      \`}</style>
      <div className="archive-lightbox-card">
        <div className="archive-lightbox-media" />
      </div>
    </section>
  );
}
`;
    const globalsCss = `
.archive-lightbox-card { grid-template-columns: 1fr 1fr; }
.unrelated-section { padding: 48px; }
@media (max-width: 680px) {
  .archive-lightbox-card { grid-template-columns: 1fr; }
  .archive-lightbox-media { height: 260px; }
}
@media (max-width: 520px) {
  .unrelated-section { padding: 12px; }
}
`;
    const cssRulesIndex = [
      ...parseCssClassRules(globalsCss, 'app/globals.css', 'globals'),
    ];

    const detected = detectCodeComponentBreakpoints(code, cssRulesIndex, {
      filePath: 'components/InteractiveArchive.tsx',
    });

    // Should find 1024 (min-width), 960 (component <style>), 680 (merged node-override + globals class),
    // and ignore 520 because .unrelated-section is not used in this component.
    expect(detected.map((b) => `${b.queryType}:${b.width}`)).toEqual([
      'min-width:1024',
      'max-width:960',
      'max-width:680',
    ]);

    const bp680 = detected.find((b) => b.width === 680)!;
    expect(bp680.editable).toBe(true);
    expect(bp680.selectors).toContain('[data-id="card-1"]');
    expect(bp680.selectors).toContain('.archive-lightbox-card');
    expect(bp680.selectors).toContain('.archive-lightbox-media');
  });
});
