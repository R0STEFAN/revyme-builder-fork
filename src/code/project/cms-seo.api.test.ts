import { describe, it, expect, vi, beforeEach } from 'vitest';

const fsStore = vi.hoisted(() => new Map<string, string>());

vi.mock('./project-fs', () => ({
  projectFS: {
    readFile: vi.fn((path: string) => fsStore.get(path) ?? null),
    writeFile: vi.fn((path: string, content: string) => { fsStore.set(path, content); }),
    deleteFile: vi.fn((path: string) => { fsStore.delete(path); }),
    listFiles: vi.fn((dir?: string) => {
      const prefix = dir ? (dir.endsWith('/') ? dir : dir + '/') : '';
      const result: string[] = [];
      for (const path of fsStore.keys()) {
        if (!prefix || path.startsWith(prefix)) result.push(path);
      }
      return result.sort();
    }),
    exists: vi.fn((path: string) => fsStore.has(path)),
    dump: vi.fn(() => Object.fromEntries(fsStore)),
  },
}));

vi.mock('@/backend/autosave', () => ({
  triggerAutosave: vi.fn(),
}));

import { saveApiCollection, setCmsMode } from './cms-api-config';
import { buildCmsDetailServerWrapper } from './cms-seo';

describe('cms-seo — API Headless CMS Server Wrapper Generation', () => {
  beforeEach(() => {
    fsStore.clear();
  });

  it('generates standard local JSON import wrapper when collection is local', () => {
    const code = buildCmsDetailServerWrapper({
      collection: 'articles',
      bindings: { title: 'name' },
    });

    expect(code).toContain("import articles from '@/cms/articles.json';");
    expect(code).toContain('export async function generateMetadata');
    expect(code).toContain('<Suspense fallback={null}>');
    expect(code).toContain('<CmsDetailContent params={params} />');
  });

  it('generates async server fetch wrapper with process.env headers for API collection', () => {
    saveApiCollection('tattoos', {
      name: 'Tattoos',
      slug: 'tattoos',
      provider: 'directus',
      url: 'https://cms.example.com/items/tattoos',
      method: 'GET',
      headers: {
        Authorization: 'Bearer process.env.DIRECTUS_TOKEN',
      },
      defaultParams: {
        fields: '*.*',
      },
      cacheMaxAge: 14400,
    });
    setCmsMode('api');

    const code = buildCmsDetailServerWrapper({
      collection: 'tattoos',
      bindings: { title: 'name', description: 'desc' },
      includeStaticParams: true,
    });

    // Does not import static JSON in server wrapper
    expect(code).not.toContain("import tattoos from '@/cms/tattoos.json';");
    // Imports notFound
    expect(code).toContain("import { notFound } from 'next/navigation';");
    // Contains process.env token header interpolation
    expect(code).toContain('`Bearer ${process.env.DIRECTUS_TOKEN}`');
    // Generates metadata with cached server fetch helper
    expect(code).toContain('export async function generateMetadata');
    expect(code).toContain("'use cache';");
    expect(code).toContain('revalidate: 14400');
    expect(code).toContain("cacheTag('cms', 'cms:tattoos', `cms:tattoos:${slug}`)");
    // Generates static params
    expect(code).toContain('export async function generateStaticParams');
    // Renders dynamic params inside Suspense boundary
    expect(code).toContain('<Suspense fallback={null}>');
    expect(code).toContain('<CmsDetailContent params={params} />');
    expect(code).not.toContain('export const dynamicParams = true;');
    expect(code).toContain('notFound()');
    expect(code).toContain('<PageClient item={item} />');
  });

  it('generates server fetch wrapper with evaluated defaultQueryParams fx expressions', () => {
    saveApiCollection('posts', {
      name: 'Posts',
      slug: 'posts',
      provider: 'custom_rest',
      url: 'https://cms.example.com/api/posts',
      method: 'GET',
      headers: {},
      defaultQueryParams: [
        { key: 'locale', value: '{params.lang || "uk"}', isExpression: true },
        { key: 'format', value: 'json', isExpression: false },
      ],
    });
    setCmsMode('api');

    const code = buildCmsDetailServerWrapper({
      collection: 'posts',
      bindings: { title: 'title' },
    });

    expect(code).toContain('evaluateParam');
    expect(code).toContain('locale');
    expect(code).toContain('format');
    expect(code).toContain('{ slug, lang }');
  });
});
