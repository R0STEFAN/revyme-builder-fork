import { describe, it, expect, beforeEach } from 'vitest';
import { getDefaultStore } from 'jotai';
import {
  applyPropPathUpdate,
  detectInstancePropTranslationKey,
  parsePropPath,
  readPropPathValue,
  updateCodeComponentPropPathInCode,
} from './code-component-prop-path';
import { handleCodeComponentPropEdit } from '@/canvas/canvas-bridge';
import { initMutationQueue, setActiveFilePath } from '../mutation/mutation-queue';
import { projectFS, resetProjectFS } from '../project/project-fs';
import { activeFilePathAtom } from '../project/active-file-store';
import { activeLocaleAtom } from '../stores/locale-store';

describe('parsePropPath', () => {
  it('parses flat, dotted, and indexed array paths', () => {
    expect(parsePropPath('headline')).toEqual(['headline']);
    expect(parsePropPath('items[1].title')).toEqual(['items', 1, 'title']);
    expect(parsePropPath('sections[0].cards[2].label')).toEqual(['sections', 0, 'cards', 2, 'label']);
    expect(parsePropPath('hero.cta.label')).toEqual(['hero', 'cta', 'label']);
    expect(parsePropPath('tags[0]')).toEqual(['tags', 0]);
    expect(parsePropPath('')).toEqual([]);
  });
});

describe('applyPropPathUpdate', () => {
  it('updates a top-level text prop immutably', () => {
    const orig = { headline: 'Old', align: 'left' };
    const next = applyPropPathUpdate(orig, 'headline', 'New Headline');
    expect(next).toEqual({ headline: 'New Headline', align: 'left' });
    expect(orig.headline).toBe('Old');
    expect(next).not.toBe(orig);
  });

  it('updates a nested objectList item field without mutating original array', () => {
    const orig = {
      items: [
        { title: 'A', desc: '1' },
        { title: 'B', desc: '2' },
      ],
    };
    const next = applyPropPathUpdate(orig, 'items[1].title', 'B Updated');
    expect(next.items[1].title).toBe('B Updated');
    expect(next.items[1].desc).toBe('2');
    expect(orig.items[1].title).toBe('B');
    expect(next.items).not.toBe(orig.items);
    expect(next.items[1]).not.toBe(orig.items[1]);
    expect(next.items[0]).toBe(orig.items[0]);
  });

  it('supports deeply nested paths and initializes missing containers safely', () => {
    const next = applyPropPathUpdate({} as Record<string, any>, 'sections[0].cards[1].label', 'Featured');
    expect(next.sections[0].cards[1].label).toBe('Featured');
    expect(readPropPathValue(next, 'sections[0].cards[1].label')).toBe('Featured');
  });
});

describe('updateCodeComponentPropPathInCode', () => {
  it('updates a flat string prop on a component instance', () => {
    const code = `
      export default function Page() {
        return (
          <div data-id="root">
            <HeroSection data-id="hero-1" headline="Old Title" align="left" />
          </div>
        );
      }
    `;
    const next = updateCodeComponentPropPathInCode(code, 'hero-1', 'headline', 'New Title');
    expect(next).toContain('headline="New Title"');
    expect(next).toContain('align="left"');
  });

  it('inserts a flat prop when absent from the instance tag', () => {
    const code = `
      export default function Page() {
        return <HeroSection data-id="hero-1" align="left" />;
      }
    `;
    const next = updateCodeComponentPropPathInCode(code, 'hero-1', 'headline', 'Inserted');
    expect(next).toContain('headline="Inserted"');
    expect(next).toContain('align="left"');
  });

  it('updates a nested objectList item path inside an array prop expression', () => {
    const code = `
      export default function Page() {
        return (
          <FeatureGrid
            data-id="grid-1"
            items={[{ title: 'A', desc: '1' }, { title: 'B', desc: '2' }]}
          />
        );
      }
    `;
    const next = updateCodeComponentPropPathInCode(code, 'grid-1', 'items[1].title', 'B Updated');
    expect(next).toContain('"title":"B Updated"');
    expect(next).toContain('"title":"A"');
    expect(next).toContain('"desc":"2"');
  });

  it('uses fallbackRootValue when nested array prop is omitted from the instance tag', () => {
    const code = `
      export default function Page() {
        return <FeatureGrid data-id="grid-1" />;
      }
    `;
    const next = updateCodeComponentPropPathInCode(
      code,
      'grid-1',
      'items[0].title',
      'Custom First',
      [{ title: 'Default First', desc: 'Desc' }],
    );
    expect(next).toContain('"title":"Custom First"');
    expect(next).toContain('"desc":"Desc"');
  });
});

describe('detectInstancePropTranslationKey', () => {
  it('detects {t("key")} on a flat instance prop', () => {
    const code = `
      export default function Page() {
        return <HeroSection data-id="hero-1" headline={t('hero-1__attr_headline')} />;
      }
    `;
    expect(detectInstancePropTranslationKey(code, 'hero-1', 'headline')).toBe('hero-1__attr_headline');
    expect(detectInstancePropTranslationKey(code, 'hero-1', 'subtitle')).toBeNull();
  });

  it('detects {t("key")} inside a nested array prop path', () => {
    const code = `
      export default function Page() {
        return (
          <FeatureGrid
            data-id="grid-1"
            items={[{ title: t('grid_item_0_title') }, { title: 'Static' }]}
          />
        );
      }
    `;
    expect(detectInstancePropTranslationKey(code, 'grid-1', 'items[0].title')).toBe('grid_item_0_title');
    expect(detectInstancePropTranslationKey(code, 'grid-1', 'items[1].title')).toBeNull();
  });
});

describe('handleCodeComponentPropEdit locale-aware routing', () => {
  const PAGE_FILE = 'app/page.client.tsx';
  let flushedCode = '';

  beforeEach(() => {
    flushedCode = '';
    const store = getDefaultStore();
    resetProjectFS(new Map());
    projectFS.writeFile('i18n/config.json', JSON.stringify({
      defaultLocale: 'en',
      locales: [{ code: 'en', label: 'English' }, { code: 'fr', label: 'French' }],
    }));
    projectFS.writeFile('messages/en.json', '{}');
    projectFS.writeFile('messages/fr.json', '{}');
    store.set(activeFilePathAtom, PAGE_FILE);
    setActiveFilePath(PAGE_FILE);
    store.set(activeLocaleAtom, 'en');
  });

  it('updates literal and nested array prop in page.client.tsx on default locale', async () => {
    const initial = `
      export default function Page() {
        return (
          <HeroSection
            data-id="hero-1"
            headline="Original"
            items={[{ title: 'A', desc: '1' }, { title: 'B', desc: '2' }]}
          />
        );
      }
    `;
    projectFS.writeFile(PAGE_FILE, initial);
    initMutationQueue(initial, (next) => {
      flushedCode = next;
      projectFS.writeFile(PAGE_FILE, next);
    });

    await handleCodeComponentPropEdit({ nodeId: 'hero-1', propPath: 'headline', value: 'Edited' });
    expect(flushedCode).toContain('headline="Edited"');

    await handleCodeComponentPropEdit({ nodeId: 'hero-1', propPath: 'items[1].title', value: 'B2' });
    expect(flushedCode).toContain('"title":"B2"');
    expect(flushedCode).toContain('"title":"A"');
  });

  it('writes to messages/{activeLocale}.json when prop is bound to {t(key)} without overwriting JSX', async () => {
    const initial = `
      import { useTranslations } from 'next-intl';
      export default function Page() {
        const t = useTranslations('home');
        return <HeroSection data-id="hero-1" headline={t('hero_headline')} />;
      }
    `;
    projectFS.writeFile(PAGE_FILE, initial);
    initMutationQueue(initial, (next) => {
      flushedCode = next;
      projectFS.writeFile(PAGE_FILE, next);
    });

    await handleCodeComponentPropEdit({ nodeId: 'hero-1', propPath: 'headline', value: 'Translated EN' });
    expect(flushedCode).toBe('');
    expect(projectFS.readFile(PAGE_FILE)).toContain("headline={t('hero_headline')}");
    expect(JSON.parse(projectFS.readFile('messages/en.json')!)).toEqual({
      home: { hero_headline: 'Translated EN' },
    });
  });

  it('writes to messages/{activeLocale}.json on non-default locale without overwriting default literal in page.client.tsx', async () => {
    const store = getDefaultStore();
    store.set(activeLocaleAtom, 'fr');

    const initial = `
      export default function Page() {
        return <HeroSection data-id="hero-1" headline="Original English" />;
      }
    `;
    projectFS.writeFile(PAGE_FILE, initial);
    initMutationQueue(initial, (next) => {
      flushedCode = next;
      projectFS.writeFile(PAGE_FILE, next);
    });

    await handleCodeComponentPropEdit({ nodeId: 'hero-1', propPath: 'headline', value: 'Titre Français' });
    // Default-locale literal in page.client.tsx MUST NOT be overwritten
    expect(flushedCode).toBe('');
    expect(projectFS.readFile(PAGE_FILE)).toContain('headline="Original English"');
    expect(projectFS.readFile(PAGE_FILE)).not.toContain('Titre Français');
    // French dictionary receives the localized value and English default is seeded
    expect(JSON.parse(projectFS.readFile('messages/fr.json')!)).toEqual({
      home: { 'hero-1__attr_headline': 'Titre Français' },
    });
    expect(JSON.parse(projectFS.readFile('messages/en.json')!)).toEqual({
      home: { 'hero-1__attr_headline': 'Original English' },
    });
  });
});
