// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import React from 'react';
import TranslationPanel from './TranslationPanel';
import { selectedIdsAtom } from '@/code/stores/store';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { activeLocaleAtom } from '@/code/stores/locale-store';
import { projectFS, projectVersionAtom } from '@/code/project/project-fs';
import * as translationOps from '@/code/project/translation-ops';

vi.mock('@/code/project/translation-ops', () => ({
  commitTranslationText: vi.fn(),
  commitTranslationAttr: vi.fn(),
  readTranslationText: vi.fn(),
}));

vi.mock('./RichLocaleField', () => ({
  default: () => <div data-testid="rich-locale-field" />,
}));

describe('TranslationPanel', () => {
  const store = getDefaultStore();

  beforeEach(() => {
    vi.clearAllMocks();
    projectFS.writeFile(
      'i18n/config.json',
      JSON.stringify({
        defaultLocale: 'uk',
        locales: [
          { code: 'uk', label: 'Ukrainian' },
          { code: 'en', label: 'English' },
        ],
      }),
    );
    store.set(activeFilePathAtom, 'app/page.client.tsx');
    store.set(projectVersionAtom, (v) => v + 1);
    store.set(activeLocaleAtom, 'en');
  });

  afterEach(() => {
    cleanup();
  });

  it('ignores non-linguistic numeric/symbol nodes when computing progress percentage', () => {
    projectFS.writeFile(
      'app/page.client.tsx',
      `export default function Page() {
        const t = (k: string) => k;
        return (
          <div data-id="root">
            <span data-id="title-1">{t('title-1')}</span>
            <span data-id="stat-1">64+</span>
            <span data-id="stat-2">120 / 35</span>
          </div>
        );
      }`,
    );
    store.set(projectVersionAtom, (v) => v + 1);
    store.set(selectedIdsAtom, ['title-1']);

    vi.mocked(translationOps.readTranslationText).mockImplementation(({ key, locale }) => {
      if (locale === 'en' && key === 'title-1') return 'Portraits';
      if (locale === 'uk' && key === 'title-1') return 'Портрети';
      return null;
    });

    render(<TranslationPanel />);
    const pill = document.body.querySelector('[data-translation-pill]')!;
    expect(pill.textContent).toContain('Editing English Translation · 100%');
  });

  it('provides a one-click "Same as default" action for empty non-default fields', () => {
    projectFS.writeFile(
      'app/page.client.tsx',
      `export default function Page() {
        return (
          <div data-id="root">
            <span data-id="brand-1">Solomiya Vesna Studio</span>
          </div>
        );
      }`,
    );
    store.set(projectVersionAtom, (v) => v + 1);
    store.set(selectedIdsAtom, ['brand-1']);

    vi.mocked(translationOps.readTranslationText).mockReturnValue(null);

    render(<TranslationPanel />);
    const pill = document.body.querySelector('[data-translation-pill]')!;
    expect(pill.textContent).toContain('0%');

    const keepBtn = document.body.querySelector('[data-translation-keep-default]') as HTMLButtonElement;
    expect(keepBtn).toBeTruthy();
    fireEvent.click(keepBtn);

    expect(translationOps.commitTranslationText).toHaveBeenCalledWith({
      filePath: 'app/page.client.tsx',
      nodeId: 'brand-1',
      locale: 'en',
      defaultLocale: 'uk',
      text: 'Solomiya Vesna Studio',
      fallbackDefaultText: 'Solomiya Vesna Studio',
      rich: undefined,
    });
  });
});
