import { describe, it, expect, beforeEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { resetProjectFS } from '@/code/project/project-fs';
import {
  compileCodeComponent,
  clearCodeComponentCache,
  setCanvasRuntimeLocale,
  setCanvasCmsData,
} from './code-component-runtime';

describe('code-component-runtime live i18n, CMS JSON, MODULE_MAP and sibling imports', () => {
  beforeEach(() => {
    clearCodeComponentCache();
    resetProjectFS(new Map([
      ['messages/uk.json', JSON.stringify({ hero: { title: 'Соломія Весна' } })],
      ['cms/series.json', JSON.stringify([{ id: '1', title: 'Світло ранку' }])],
      [
        'components/BadgePill.tsx',
        `
          'use client';
          export function BadgePill({ label }: { label: string }) {
            return <span data-badge="true">{label}</span>;
          }
          export default BadgePill;
        `,
      ],
    ]));
    setCanvasRuntimeLocale('uk', { hero: { title: 'Соломія Весна' } });
    setCanvasCmsData({});
  });

  it('resolves next-intl translations and @/cms/*.json imports inside compiled code components', () => {
    const code = `
      'use client';
      import { useTranslations, useLocale } from 'next-intl';
      import series from '@/cms/series.json';
      export default function Gallery() {
        const t = useTranslations('hero');
        const locale = useLocale();
        return <div data-id="root">{locale}:{t('title')}:{series[0].title}</div>;
      }
    `;
    const Comp = compileCodeComponent(code, 'Gallery')!;
    const html = renderToStaticMarkup(React.createElement(Comp));
    expect(html).toContain('uk:Соломія Весна:Світло ранку');
  });

  it('prefers bridge-pushed _runtimeCmsCollections over stubbed/empty projectFS', () => {
    setCanvasCmsData({
      series: [{ id: '99', title: 'Міст Подільський' }],
    });
    const code = `
      'use client';
      import series from '@/cms/series.json';
      export default function GalleryBridge() {
        return <div>{series[0]?.title}</div>;
      }
    `;
    const Comp = compileCodeComponent(code, 'GalleryBridge')!;
    const html = renderToStaticMarkup(React.createElement(Comp));
    expect(html).toContain('Міст Подільський');
  });

  it('resolves clsx, lucide-react icons, and relative ./* sibling modules inside components/', () => {
    const code = `
      'use client';
      import clsx from 'clsx';
      import { ArrowRight } from 'lucide-react';
      import { BadgePill } from './BadgePill';
      export default function Card({ active = true }) {
        return (
          <div className={clsx('card', { 'is-active': active })}>
            <BadgePill label="New" />
            <ArrowRight size={16} />
          </div>
        );
      }
    `;
    const Comp = compileCodeComponent(code, 'Card')!;
    const html = renderToStaticMarkup(React.createElement(Comp));
    expect(html).toContain('card is-active');
    expect(html).toContain('data-badge="true"');
    expect(html).toContain('<svg');
  });
});
