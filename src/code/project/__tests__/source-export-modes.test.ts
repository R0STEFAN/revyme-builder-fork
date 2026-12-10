import { beforeEach, describe, expect, it } from 'vitest';
import { parse } from '@babel/parser';
import {
  buildNextConfig,
  buildSourceExport,
  prepareSiteFiles,
  stripGenerateStaticParams,
  detectPageCollectionQueries,
  injectCmsDatasetsIntoClientPage,
  orchestrateServerFetchForQueries,
  buildCmsQueryRouteHandler,
  buildCmsRevalidateRouteHandler,
  injectResponsiveImageSrcSets,
} from '../source-export';
import { buildCmsDetailServerWrapper, ensureDynamicRouteStaticParams } from '../cms-seo';
import { buildProvidersSource, PROVIDERS_MARKER } from '../providers-gen';
import { MORPHING_TEXT_COMPONENT } from '../default-code-components/MorphingText';
import { VIDEO_TEXT_COMPONENT } from '../default-code-components/VideoText';
import { saveApiCollection, setCmsMode, type ApiCollectionConfig } from '../cms-api-config';

beforeEach(() => {
  saveApiCollection('posts', {
    name: 'Posts',
    slug: 'posts',
    provider: 'directus',
    url: 'https://cms.example.invalid/items/posts',
    method: 'GET',
    headers: { Authorization: 'Bearer env:CMS_TOKEN' },
    itemsKey: 'data',
  });
  setCmsMode('api');
});

describe('Source Export Modes: Dynamic vs Hybrid SSG', () => {
  const localDetailServerWrapper = `import PageClient from './page.client';
import articles from '@/cms/articles.json';

const seoDefaults = {};
const seoBindings = {};

export async function generateMetadata({ params }) {
  const resolved = await params;
  return {};
}

export default function Page() {
  return <PageClient />;
}
`;

  const localeWrapperWithSsg = `// @revyme-locale-route
export { default, generateStaticParams } from '../[slug]/page';
`;

  const localeWrapperWithoutSsg = `// @revyme-locale-route
export { default } from '../[slug]/page';
`;

  it('Dynamic mode (ssg: false): strips generateStaticParams from detail page without legacy dynamicParams', () => {
    const apiDetailServer = buildCmsDetailServerWrapper({
      collection: 'posts',
      includeStaticParams: true,
    });
    expect(apiDetailServer).toContain('export async function generateStaticParams');

    const files = {
      'app/posts/[slug]/page.tsx': apiDetailServer,
      'app/[locale]/posts/[slug]/page.tsx': localeWrapperWithSsg,
      'app/articles/[slug]/page.tsx': localDetailServerWrapper,
    };

    const dynamicPrepared = prepareSiteFiles(files, { ssg: false });

    // Confirm Dynamic contains NO generateStaticParams and NO legacy dynamicParams
    expect(dynamicPrepared['app/posts/[slug]/page.tsx']).not.toContain('generateStaticParams');
    expect(dynamicPrepared['app/posts/[slug]/page.tsx']).not.toContain('export const dynamicParams = true;');
    expect(dynamicPrepared['app/posts/[slug]/page.tsx']).toContain('<Suspense fallback={null}>');

    // Confirm locale wrapper was stripped of generateStaticParams
    expect(dynamicPrepared['app/[locale]/posts/[slug]/page.tsx']).not.toContain('generateStaticParams');
    expect(dynamicPrepared['app/[locale]/posts/[slug]/page.tsx']).toContain('export { default } from');

    // Confirm valid JS/TS AST
    expect(() =>
      parse(dynamicPrepared['app/posts/[slug]/page.tsx'], {
        sourceType: 'module',
        plugins: ['jsx', 'typescript'],
      }),
    ).not.toThrow();

    expect(() =>
      parse(dynamicPrepared['app/[locale]/posts/[slug]/page.tsx'], {
        sourceType: 'module',
        plugins: ['jsx', 'typescript'],
      }),
    ).not.toThrow();
  });

  it('Hybrid SSG mode (ssg: true): preserves or injects generateStaticParams', () => {
    const apiDetailServer = buildCmsDetailServerWrapper({
      collection: 'posts',
      includeStaticParams: true,
    });

    const files = {
      'app/posts/[slug]/page.tsx': apiDetailServer,
      'app/[locale]/posts/[slug]/page.tsx': localeWrapperWithoutSsg,
      'app/articles/[slug]/page.tsx': localDetailServerWrapper,
    };

    const hybridPrepared = prepareSiteFiles(files, { ssg: true });

    // Preserves generateStaticParams in API CMS detail page
    expect(hybridPrepared['app/posts/[slug]/page.tsx']).toContain('export async function generateStaticParams');

    // Injects generateStaticParams in local CMS detail page
    expect(hybridPrepared['app/articles/[slug]/page.tsx']).toContain('export async function generateStaticParams');

    // Injects generateStaticParams into locale route wrapper
    expect(hybridPrepared['app/[locale]/posts/[slug]/page.tsx']).toContain(
      'export { default, generateStaticParams } from',
    );
  });

  it('Direct comparison between Dynamic mode (ssg: false) and Hybrid SSG mode (ssg: true)', () => {
    const apiDetailServer = buildCmsDetailServerWrapper({
      collection: 'posts',
      includeStaticParams: true,
    });

    const initialFiles = {
      'app/posts/[slug]/page.tsx': apiDetailServer,
      'app/articles/[slug]/page.tsx': localDetailServerWrapper,
      'app/[locale]/posts/[slug]/page.tsx': localeWrapperWithSsg,
    };

    const dynamicOutput = prepareSiteFiles(initialFiles, { ssg: false });
    const hybridOutput = prepareSiteFiles(initialFiles, { ssg: true });

    // Dynamic mode has NO generateStaticParams anywhere in server wrappers
    for (const [path, code] of Object.entries(dynamicOutput)) {
      if (path.endsWith('page.tsx')) {
        expect(code).not.toContain('generateStaticParams');
      }
    }

    // Hybrid mode HAS generateStaticParams in CMS detail and locale wrappers
    expect(hybridOutput['app/posts/[slug]/page.tsx']).toContain('generateStaticParams');
    expect(hybridOutput['app/articles/[slug]/page.tsx']).toContain('generateStaticParams');
    expect(hybridOutput['app/[locale]/posts/[slug]/page.tsx']).toContain('generateStaticParams');
  });

  it('stripGenerateStaticParams helper handles multi-line comments and nested braces cleanly', () => {
    const code = `
export async function generateStaticParams() {
  const query = { nested: { val: 1 } };
  const str = "braces { inside } string";
  return [{ slug: 'a' }, { slug: 'b' }];
}

export default async function Page() {
  return <div>Detail</div>;
}
`;
    const stripped = stripGenerateStaticParams(code);
    expect(stripped).not.toContain('generateStaticParams');
    expect(stripped).toContain('export default async function Page');
    expect(stripped).not.toContain('export const dynamicParams = true;');
  });

  it('Hybrid SSG mode: generates generateStaticParams for arbitrary multi-segment and non-slug dynamic routes', () => {
    const files = {
      'app/gallery/[category]/page.tsx': `import PageClient from './page.client';
export const metadata = {};
export default function Page() {
  return <PageClient />;
}`,
      'app/gallery/[category]/[place]/page.tsx': `import PageClient from './page.client';
export const metadata = {};
export default async function Page() {
  return <PageClient />;
}`,
      'components/Navbar.tsx': `import React from 'react';
import Link from 'next/link';
import placements from '@/cms/placements.json';
export default function Navbar() {
  return (
    <div>
      <Link href="/gallery/women">Women</Link>
      {placements.map((item: any) => (
        <Link key={item.slug} href={"/gallery/men/" + item.slug}>{item.name}</Link>
      ))}
    </div>
  );
}`,
      'cms/placements.json': JSON.stringify([
        { name: 'На передпліччі', slug: 'peredplichcha' },
        { name: 'На спині', slug: 'spina' },
      ]),
    };

    const hybridPrepared = prepareSiteFiles(files, { ssg: true });

    // Single-segment non-slug route receives generateStaticParams with discovered categories
    const catPage = hybridPrepared['app/gallery/[category]/page.tsx'];
    expect(catPage).toContain('export async function generateStaticParams');
    expect(catPage).toContain('"category": "women"');
    expect(catPage).toContain('"category": "men"');

    // Multi-segment dynamic route receives generateStaticParams with cartesian combinations
    const placePage = hybridPrepared['app/gallery/[category]/[place]/page.tsx'];
    expect(placePage).toContain('export async function generateStaticParams');
    expect(placePage).toContain('"category": "men"');
    expect(placePage).toContain('"place": "peredplichcha"');
    expect(placePage).toContain('"place": "spina"');

    // In Dynamic mode, they remain clean without generateStaticParams
    const dynamicPrepared = prepareSiteFiles(hybridPrepared, { ssg: false });
    expect(dynamicPrepared['app/gallery/[category]/page.tsx']).not.toContain('generateStaticParams');
    expect(dynamicPrepared['app/gallery/[category]/[place]/page.tsx']).not.toContain('generateStaticParams');
  });
});

describe('Server fetch orchestration for arbitrary collection lists', () => {
  const clientPageWithList = `'use client';

import React from 'react';
import tattoos from '@/cms/tattoos.json';

export default function Page() {
  return (
    <div data-id="root">
      <div
        data-id="gallery-grid"
        data-query-config={JSON.stringify({
          isApiMode: true,
          params: [
            { key: 'filter[category][_eq]', value: 'params.category', isExpression: true },
            { key: 'filter[place][_eq]', value: 'params.place', isExpression: true },
            { key: 'limit', value: '20' },
          ],
        })}
      >
        {tattoos.map((item: any, idx: number) => (
          <div data-id="card" key={idx}>
            <p data-id="title">{item.title}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
`;

  const serverWrapper = `import PageClient from './page.client';

export const metadata = {};

export default function Page() {
  return <PageClient />;
}
`;

  it('detects collection query config with balanced tags and expression params', () => {
    const queries = detectPageCollectionQueries(clientPageWithList);
    expect(queries).toHaveLength(1);
    expect(queries[0].listId).toBe('gallery-grid');
    expect(queries[0].source).toBe('tattoos');
    expect(queries[0].queryConfig.params).toHaveLength(3);
  });

  it('detects collection query config and injects cmsDatasets even with pagination .slice() and multiple imports', () => {
    const paginatedClientPage = `import tattoos from '@/cms/tattoos.json';
import categories from '@/cms/categories.json';
import placements from '@/cms/placements.json';

export default function Page() {
  const [limit] = useState(9);
  return (
    <div data-id="root">
      <div
        data-id="gallery-grid"
        data-pagination="loadMore:9"
        data-query-config={JSON.stringify({
          isApiMode: true,
          params: [
            { key: 'filter[category][_eq]', value: 'params.category', isExpression: true },
            { key: 'filter[place][_eq]', value: 'params.place', isExpression: true },
          ],
        })}
      >
        {tattoos.slice(0, limit).map((item: any, idx: number) => (
          <div data-id="card" key={idx}>
            <p data-id="title">{item.title}</p>
          </div>
        ))}
      </div>
    </div>
  );
}`;

    const queries = detectPageCollectionQueries(paginatedClientPage);
    expect(queries).toHaveLength(1);
    expect(queries[0].listId).toBe('gallery-grid');
    expect(queries[0].source).toBe('tattoos');

    const updatedClient = injectCmsDatasetsIntoClientPage(paginatedClientPage, queries);
    expect(updatedClient).toContain(
      "(cmsDatasets?.['gallery-grid'] || cmsDatasets?.['tattoos'] || tattoos).slice(0, limit).map(",
    );
  });

  it('injects datasetExpr into hasMoreVar useState and useEffect for remote paginated collections', () => {
    const remotePage = `import React, { useState, useEffect } from 'react';
import tattoos from '@/cms/tattoos.json';
import LoadMore from '@/components/LoadMore';
export default function Page() {
  const [itemsGrid, setItemsGrid] = useState(() => (Array.isArray(tattoos) ? tattoos.slice(0, 4) : []));
  const [hasMoreGrid, setHasMoreGrid] = useState(true);
  useEffect(() => {
    setItemsGrid(Array.isArray(tattoos) ? tattoos.slice(0, 4) : []);
    setHasMoreGrid(true);
  }, [tattoos]);
  return <div data-id="root">
    <div data-id="grid" data-query-config='{"source":"tattoos"}' data-pagination="loadMore:4" data-remote-pagination="true">
      {itemsGrid.map((item, idx) => <div data-id="card" key={idx}>{item.title}</div>)}
    </div>
    {hasMoreGrid && <LoadMore data-id="loadmore-grid" />}
  </div>;
}`;
    const queries = detectPageCollectionQueries(remotePage);
    const updated = injectCmsDatasetsIntoClientPage(remotePage, queries);
    expect(updated).toContain("const [hasMoreGrid, setHasMoreGrid] = useState(() => (Array.isArray((cmsDatasets?.['grid'] || cmsDatasets?.['tattoos'] || tattoos)) ? (cmsDatasets?.['grid'] || cmsDatasets?.['tattoos'] || tattoos).length > 4 : true));");
    expect(updated).toContain("setHasMoreGrid(Array.isArray((cmsDatasets?.['grid'] || cmsDatasets?.['tattoos'] || tattoos)) ? (cmsDatasets?.['grid'] || cmsDatasets?.['tattoos'] || tattoos).length > 4 : true);");
  });

  it('safely injects datasetExpr into hasMoreVar useState when already initialized with lazy arrow function', () => {
    const remotePage = `import React, { useState, useEffect } from 'react';
import tattoos from '@/cms/tattoos.json';
import Spinner from '@/components/Spinner';
export default function Page() {
  const [itemsGrid, setItemsGrid] = useState(() => (Array.isArray(tattoos) ? tattoos.slice(0, 4) : []));
  const [hasMoreGrid, setHasMoreGrid] = useState(() => (Array.isArray(tattoos) ? tattoos.length > 4 : true));
  return <div data-id="root">
    <div data-id="grid" data-query-config='{"source":"tattoos"}' data-pagination="infinite:4" data-remote-pagination="true">
      {itemsGrid.map((item, idx) => <div data-id="card" key={idx}>{item.title}</div>)}
    </div>
  </div>;
}`;
    const queries = detectPageCollectionQueries(remotePage);
    const updated = injectCmsDatasetsIntoClientPage(remotePage, queries);
    expect(updated).toContain("const [hasMoreGrid, setHasMoreGrid] = useState(() => (Array.isArray((cmsDatasets?.['grid'] || cmsDatasets?.['tattoos'] || tattoos)) ? (cmsDatasets?.['grid'] || cmsDatasets?.['tattoos'] || tattoos).length > 4 : true));");
    expect(updated).not.toContain("=> (Array.isArray(tattoos) ? tattoos.length > 4 : true)); =>");
  });

  it('injects cmsDatasets into client page mapping and Page component signature', () => {
    const updatedClient = injectCmsDatasetsIntoClientPage(clientPageWithList);

    expect(updatedClient).toContain(
      "export default function Page({ cmsDatasets }: { cmsDatasets?: Record<string, any[]> } = {})",
    );
    expect(updatedClient).toContain(
      "(cmsDatasets?.['gallery-grid'] || cmsDatasets?.['tattoos'] || tattoos).map(",
    );
  });

  it('orchestrates server fetch in page.tsx with resolved route params, headers, and timeout', () => {
    const queries = detectPageCollectionQueries(clientPageWithList);
    const apiConfigs = {
      tattoos: {
        slug: 'tattoos',
        name: 'Tattoos',
        provider: 'directus' as const,
        url: 'https://api.example.com/items/tattoos',
        method: 'GET' as const,
        headers: { Authorization: 'Bearer env:CMS_API_KEY' },
        defaultParams: { fields: '*.*' },
        cacheMaxAge: 3600,
        itemsKey: 'data',
      },
    };

    const orchestrated = orchestrateServerFetchForQueries(serverWrapper, queries, apiConfigs);

    // Checks Suspense + async params resolution
    expect(orchestrated).toContain('<Suspense fallback={null}>');
    expect(orchestrated).toContain('async function CmsPageContent({ params }');
    expect(orchestrated).toContain('const routeParams = (params ? await params : {})');

    // Checks parameter evaluation & construction
    expect(orchestrated).toContain('function evaluateParam(');
    expect(orchestrated).toContain('evaluateParam("params.category", routeParams)');
    expect(orchestrated).toContain('evaluateParam("params.place", routeParams)');
    expect(orchestrated).toContain('qParams_0.set("limit", "20")');

    // Checks fetch call, headers, timeout, and use cache + cacheLife + cacheTag
    expect(orchestrated).toContain('signal: AbortSignal.timeout(10000)');
    expect(orchestrated).toContain('${process.env.CMS_API_KEY}');
    expect(orchestrated).toContain("'use cache';");
    expect(orchestrated).toContain('revalidate: 3600');
    expect(orchestrated).toContain("cacheTag('cms', 'cms:tattoos')");

    // Checks datasets assignment and PageClient prop
    expect(orchestrated).toContain('cmsDatasets["gallery-grid"] = items_0;');
    expect(orchestrated).toContain('<PageClient cmsDatasets={cmsDatasets} />');

    // Confirms valid JS/TS AST
    expect(() =>
      parse(orchestrated, {
        sourceType: 'module',
        plugins: ['jsx', 'typescript'],
      }),
    ).not.toThrow();
  });

  it('prepareSiteFiles end-to-end orchestrates both page.tsx and page.client.tsx for arbitrary lists', () => {
    const files = {
      '_meta/cms-api-config.json': JSON.stringify({
        mode: 'api',
        apiCollections: {
          tattoos: {
            slug: 'tattoos',
            name: 'Tattoos',
            provider: 'directus',
            url: 'https://api.example.com/items/tattoos',
            method: 'GET',
            headers: { Authorization: 'Bearer $API_SECRET' },
          },
        },
      }),
      'app/gallery/[category]/[place]/page.client.tsx': clientPageWithList,
      'app/gallery/[category]/[place]/page.tsx': serverWrapper,
    };

    const prepared = prepareSiteFiles(files, { ssg: false });

    // Client page updated
    expect(prepared['app/gallery/[category]/[place]/page.client.tsx']).toContain('cmsDatasets');
    expect(prepared['app/gallery/[category]/[place]/page.client.tsx']).toContain(
      "(cmsDatasets?.['gallery-grid'] || cmsDatasets?.['tattoos'] || tattoos).map(",
    );

    // Server wrapper updated
    expect(prepared['app/gallery/[category]/[place]/page.tsx']).toContain('signal: AbortSignal.timeout(10000)');
    expect(prepared['app/gallery/[category]/[place]/page.tsx']).toContain('${process.env.API_SECRET}');
    expect(prepared['app/gallery/[category]/[place]/page.tsx']).toContain('<PageClient cmsDatasets={cmsDatasets} />');
  });

  it('supports multiple arbitrary collection lists on the same page without collisions', () => {
    const multiListClient = `'use client';
import React from 'react';
import products from '@/cms/products.json';

export default function Page() {
  return (
    <div data-id="root">
      <div data-id="list-women" data-query-config='{"isApiMode":true,"params":[{"key":"filter[cat][_eq]","value":"\\"women\\"","isExpression":true}]}'>
        {products.map((item: any, idx: number) => <span key={idx}>{item.name}</span>)}
      </div>
      <div data-id="list-men" data-query-config='{"isApiMode":true,"params":[{"key":"filter[cat][_eq]","value":"\\"men\\"","isExpression":true}]}'>
        {products.map((item: any, idx: number) => <span key={idx}>{item.name}</span>)}
      </div>
    </div>
  );
}
`;
    const files = {
      '_meta/cms-api-config.json': JSON.stringify({
        mode: 'api',
        apiCollections: {
          products: {
            slug: 'products',
            name: 'Products',
            provider: 'directus',
            url: 'https://api.example.com/items/products',
            method: 'GET',
            headers: {},
          },
        },
      }),
      'app/shop/page.client.tsx': multiListClient,
      'app/shop/page.tsx': serverWrapper,
    };

    const prepared = prepareSiteFiles(files);
    const clientResult = prepared['app/shop/page.client.tsx'];
    const serverResult = prepared['app/shop/page.tsx'];

    expect(clientResult).toContain("cmsDatasets?.['list-women']");
    expect(clientResult).toContain("cmsDatasets?.['list-men']");

    expect(serverResult).toContain('cmsDatasets["list-women"] = items_0;');
    expect(serverResult).toContain('cmsDatasets["list-men"] = items_1;');
    expect(serverResult).toContain('<PageClient cmsDatasets={cmsDatasets} />');
  });
  it('prepares gallery route from portfolio-test2 with queryConfig and remote pagination', () => {
    const fs = require('fs');
    if (!fs.existsSync('data/projects/proj-1791960645579-j02nu7.json')) return;
    const project = JSON.parse(fs.readFileSync('data/projects/proj-1791960645579-j02nu7.json', 'utf8'));
    const files = {
      '_meta/cms-api-config.json': project.data.files['_meta/cms-api-config.json'],
      'app/(main)/gallery/[category]/[place]/page.client.tsx': project.data.files['app/(main)/gallery/[category]/[place]/page.client.tsx'],
      'app/(main)/gallery/[category]/[place]/page.tsx': project.data.files['app/(main)/gallery/[category]/[place]/page.tsx'],
    };
    const queries = detectPageCollectionQueries(files['app/(main)/gallery/[category]/[place]/page.client.tsx']);
    expect(queries).toHaveLength(1);
    expect(queries[0].source).toBe('tattoos');
    expect(queries[0].paginationLimit).toBe(4);

    const prepared = prepareSiteFiles(files, { ssg: false });
    expect(prepared['app/(main)/gallery/[category]/[place]/page.tsx']).toContain('qParams_0.set("limit", "5")');
    expect(prepared['app/(main)/gallery/[category]/[place]/page.tsx']).toContain('<PageClient cmsDatasets={cmsDatasets} />');
    expect(prepared['app/(main)/gallery/[category]/[place]/page.client.tsx']).toContain("cmsDatasets?.['frame-mv7ra9vc-5']");
    expect(prepared['app/(main)/gallery/[category]/[place]/page.client.tsx']).toContain('{itemsFrameMv7ra9vc5.map(');
    expect(prepared['app/(main)/gallery/[category]/[place]/page.client.tsx']).toContain('[tattoos, cmsDatasets]');

    const ssgPrepared = prepareSiteFiles(files, { ssg: true });
    expect(ssgPrepared['app/(main)/gallery/[category]/[place]/page.tsx']).toContain('qParams_0.set("limit", "5")');
    expect(ssgPrepared['app/(main)/gallery/[category]/[place]/page.tsx']).toContain('<PageClient cmsDatasets={cmsDatasets} />');
    expect(ssgPrepared['app/(main)/gallery/[category]/[place]/page.client.tsx']).toContain("cmsDatasets?.['frame-mv7ra9vc-5']");
    expect(ssgPrepared['app/(main)/gallery/[category]/[place]/page.client.tsx']).toContain('{itemsFrameMv7ra9vc5.map(');
    expect(ssgPrepared['app/(main)/gallery/[category]/[place]/page.client.tsx']).toContain('[tattoos, cmsDatasets]');
  });
});

describe('Application-Level Timeout & Error Handling in Server Wrappers', () => {
  it('detail server wrapper uses 10s AbortSignal timeout and distinguishes 404 from 5xx/network errors', () => {
    const wrapper = buildCmsDetailServerWrapper({
      collection: 'posts',
      includeStaticParams: true,
    });

    // Timeout signal present in fetch
    expect(wrapper).toContain('signal: AbortSignal.timeout(10000)');

    // Distinguishes 404 from 5xx
    expect(wrapper).toContain('if (res.status === 404) return { status: 404 as const, item: null };');
    expect(wrapper).toContain('if (result.status === 404 || !result.item) notFound();');
    expect(wrapper).toContain('if (!res.ok) {');
    expect(wrapper).toContain('throw new Error(`Failed to fetch CMS detail for ${slug}: ${res.status} ${res.statusText}`);');

    // Catches network error and rethrows
    expect(wrapper).toContain("console.error('Network error fetching CMS detail for ' + slug + ':', err);");
    expect(wrapper).toContain('throw err;');
  });
});

describe('buildCmsQueryRouteHandler caching & revalidate', () => {
  it('emits next: { revalidate: ... } with configured TTL or default 60', () => {
    const handler = buildCmsQueryRouteHandler({
      articles: {
        slug: 'articles',
        name: 'Articles',
        provider: 'directus' as const,
        method: 'GET',
        headers: {},
        url: 'https://cms.example.com/items/articles',
        revalidateTtl: 300,
      },
      tags: {
        slug: 'tags',
        name: 'Tags',
        provider: 'directus' as const,
        method: 'GET',
        headers: {},
        url: 'https://cms.example.com/items/tags',
      },
    });

    expect(handler).toContain("'use cache';");
    expect(handler).toContain('cacheLife({');
    expect(handler).toContain('revalidate: revalidateTtl');
    expect(handler).toContain('cacheTag(\'cms\', `cms:${collection}`)');
    expect(handler).toContain('const ttl = config.revalidateTtl ?? 60;');
    expect(handler).toContain('"revalidateTtl": 300');
  });
});

describe('Component data adaptation in source export', () => {
  it('adapts component CMS imports into /api/cms/query POST relay with { collection: ... }', () => {
    const navComponent = `'use client';
import React from 'react';
import categories from '@/cms/categories.json';

export default function Navbar() {
  return (
    <nav data-id="nav">
      {categories.map((c: any) => <a key={c.id} href={'/cat/' + c.slug}>{c.name}</a>)}
    </nav>
  );
}
`;
    const files = {
      '_meta/cms-api-config.json': JSON.stringify({
        mode: 'api',
        apiCollections: {
          categories: {
            slug: 'categories',
            name: 'Categories',
            url: 'https://cms.example.com/items/categories',
          },
        },
      }),
      'components/Navbar.tsx': navComponent,
    };

    const prepared = prepareSiteFiles(files, { buildMode: 'dynamic' });
    const result = prepared['components/Navbar.tsx'];

    expect(result).toContain("fetch('/api/cms/query'");
    expect(result).toContain("collection: 'categories'");
    expect(result).not.toContain("source: 'categories'");
    expect(result).not.toContain("source=");
  });

  it('injects CMS query hooks into the primary component instead of preceding helper functions (e.g. MotionLinkBase)', () => {
    const navWithHelpers = `'use client';
import React, { useState } from 'react';
import Link from 'next/link';
import placements from '@/cms/placements.json';
import { withResponsiveProps } from '@revyme/runtime';

const MotionLink = React.forwardRef(function MotionLinkBase({ href, ...props }: any, ref: any) {
  return href ? <Link ref={ref} href={href} {...props} /> : <div ref={ref} {...props} />;
});

function Navbar({ style }: any) {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  return (
    <nav style={style}>
      <button onClick={() => setDropdownOpen(!dropdownOpen)}>Menu</button>
      {dropdownOpen && (
        <div>
          {placements.map((item: any, idx: number) => (
            <MotionLink key={idx} href={'/items/' + item.slug}>{item.name}</MotionLink>
          ))}
        </div>
      )}
    </nav>
  );
}

export default withResponsiveProps(Navbar);
`;

    const files = {
      '_meta/cms-api-config.json': JSON.stringify({
        mode: 'api',
        apiCollections: {
          placements: {
            slug: 'placements',
            name: 'Placements',
            url: 'https://cms.example.com/items/placements',
          },
        },
      }),
      'components/Navbar.tsx': navWithHelpers,
    };

    const prepared = prepareSiteFiles(files, { ssg: true });
    const result = prepared['components/Navbar.tsx'];

    // Ensure placements hook was NOT placed inside MotionLinkBase
    const motionLinkPart = result.slice(0, result.indexOf('function Navbar'));
    expect(motionLinkPart).not.toContain('const [placements, setPlacements]');

    // Ensure placements hook WAS placed inside Navbar
    const navbarPart = result.slice(result.indexOf('function Navbar'));
    expect(navbarPart).toContain('const [placements, setPlacements] = React.useState<any[]>(placementsInitial);');
    expect(navbarPart).toContain("collection: 'placements'");
  });
});

describe('Remote CMS image optimization in export pipeline', () => {
  it('attaches srcSet and preserves query params for remote CMS images', () => {
    const pageWithImage = `'use client';
import React from 'react';

export default function Page() {
  return (
    <div data-id="root">
      <img src="https://cms.example.com/assets/banner-123.jpg?token=secret123" style={{ width: '800px' }} />
    </div>
  );
}
`;
    const apiConfigs: Record<string, ApiCollectionConfig> = {
      banner: {
        slug: 'banner',
        name: 'Banner',
        provider: 'directus',
        method: 'GET',
        headers: {},
        url: 'https://cms.example.com/items/banner',
        imageOptimization: {
          enabled: true,
          engine: 'directus',
          quality: 80,
          format: 'webp',
        },
      },
    };

    const out = injectResponsiveImageSrcSets(pageWithImage, apiConfigs);
    expect(out).toContain('srcSet="');
    expect(out).toContain('width=640');
    expect(out).toContain('quality=80');
    expect(out).toContain('format=webp');
    expect(out).toContain('token=secret123');
    expect(out).toContain('640w');
  });

  it('bypasses signed remote image URLs without attaching transformed srcSet', () => {
    const pageWithSignedImage = `'use client';
import React from 'react';

export default function Page() {
  return (
    <div data-id="root">
      <img src="https://cms.example.com/assets/img.jpg?X-Amz-Signature=abcdef123456" style={{ width: '800px' }} />
    </div>
  );
}
`;
    const apiConfigs: Record<string, ApiCollectionConfig> = {
      banner: {
        slug: 'banner',
        name: 'Banner',
        provider: 'directus',
        method: 'GET',
        headers: {},
        url: 'https://cms.example.com/items/banner',
        imageOptimization: {
          enabled: true,
          engine: 'directus',
        },
      },
    };

    const out = injectResponsiveImageSrcSets(pageWithSignedImage, apiConfigs);
    expect(out).not.toContain('width=640');
  });
});

describe('On-demand revalidation handler generation', () => {
  it('emits app/api/revalidate/route.ts when API collections exist', () => {
    const files = {
      '_meta/cms-api-config.json': JSON.stringify({
        mode: 'api',
        apiCollections: {
          posts: {
            slug: 'posts',
            name: 'Posts',
            url: 'https://cms.example.com/items/posts',
          },
        },
      }),
      'app/page.tsx': 'export default function Page() { return <div>Home</div>; }',
    };

    const prepared = prepareSiteFiles(files);
    const route = prepared['app/api/revalidate/route.ts'];
    expect(route).toBeDefined();
    expect(route).toContain('revalidatePath');
    expect(route).toContain('revalidateTag(String(tag), cacheProfile)');
    expect(route).toContain('revalidateTag(collectionTag, cacheProfile)');
    expect(route).toContain("const cacheProfile = immediate ? { expire: 0 } : (profile || 'max');");
    expect(route).toContain('REVALIDATION_SECRET');
    expect(() =>
      parse(route, {
        sourceType: 'module',
        plugins: ['typescript'],
      }),
    ).not.toThrow();
  });
});

describe('Differentiated link prefetching', () => {
  it('injects prefetch={true} on navigation links and intent prefetch on repeating collection items', () => {
    const navCode = `'use client';
import React from 'react';
import Link from 'next/link';

export default function Navbar() {
  return (
    <nav data-id="nav">
      <Link href="/about">About</Link>
    </nav>
  );
}
`;
    const repeaterCode = `'use client';
import React from 'react';
import Link from 'next/link';

export default function List() {
  return (
    <div data-id="root">
      <Link data-cms-nav="row" href="/posts/hello">Hello</Link>
    </div>
  );
}
`;
    const files = {
      'components/Navbar.tsx': navCode,
      'app/list/page.client.tsx': repeaterCode,
    };

    const prepared = prepareSiteFiles(files);
    expect(prepared['components/Navbar.tsx']).toContain('prefetch={true}');
    expect(prepared['app/list/page.client.tsx']).toContain('router.prefetch');
  });

  it('honors explicit data-prefetch choices: off, viewport, intent', () => {
    const customCode = `'use client';
import React from 'react';
import Link from 'next/link';

export default function Page() {
  return (
    <div data-id="root">
      <Link data-prefetch="off" href="/page1">Disabled</Link>
      <Link data-prefetch="viewport" href="/page2">Eager</Link>
      <Link data-prefetch="intent" href="/page3">Intent</Link>
    </div>
  );
}
`;
    const files = {
      'app/custom/page.client.tsx': customCode,
    };

    const prepared = prepareSiteFiles(files);
    const out = prepared['app/custom/page.client.tsx'];
    expect(out).toContain('data-prefetch="off"');
    expect(out).toContain('prefetch={false}');
    expect(out).toContain('data-prefetch="viewport"');
    expect(out).toContain('prefetch={true}');
    expect(out).toContain('data-prefetch="intent"');
    expect(out).toContain('router.prefetch');
  });

  it('honors responsive data-prefetch overrides across breakpoints', () => {
    const customCode = `'use client';
import React from 'react';
import Link from 'next/link';

export default function Page() {
  return (
    <div data-id="root">
      <Link data-prefetch="intent" data-prefetch-tablet="viewport" data-prefetch-mobile="viewport" href="/page1">Responsive Link</Link>
    </div>
  );
}
`;
    const files = {
      'app/custom/page.client.tsx': customCode,
    };

    const prepared = prepareSiteFiles(files);
    const out = prepared['app/custom/page.client.tsx'];
    expect(out).toContain('data-prefetch="intent"');
    expect(out).toContain('data-prefetch-tablet="viewport"');
    expect(out).toContain('data-prefetch-mobile="viewport"');
    expect(out).toContain('prefetch={false}');
    expect(out).toContain('router.prefetch');
  });
});

describe('Next.js 16 Cache Components Export Compliance', () => {
  it('buildNextConfig enables cacheComponents for server builds and omits cache keys for static export', () => {
    const serverCfg = buildNextConfig();
    expect(serverCfg).toContain('cacheComponents: true');
    // partialPrefetching is not a valid key in the pinned Next 16.2 line
    // ("Unrecognized key(s) in object: 'partialPrefetching'" on every build).
    expect(serverCfg).not.toContain('partialPrefetching');
    expect(serverCfg).not.toContain("output: 'export'");

    const staticCfg = buildNextConfig({ isStaticExport: true });
    expect(staticCfg).toContain("output: 'export'");
    expect(staticCfg).not.toContain('cacheComponents');
    expect(staticCfg).not.toContain('partialPrefetching');
  });

  it('ensureDynamicRouteStaticParams skips empty generateStaticParams and Hybrid locale wrapper skips re-exporting it', () => {
    const dynamicPage = `export default function ShopItemPage() {
  return <div>Item</div>;
}
`;
    const result = ensureDynamicRouteStaticParams({
      routePath: 'app/shop/[itemId]/page.tsx',
      serverCode: dynamicPage,
      allFiles: { 'app/shop/[itemId]/page.tsx': dynamicPage },
    });
    expect(result).toBe(dynamicPage);
    expect(result).not.toContain('generateStaticParams');

    const prepared = prepareSiteFiles(
      {
        'app/shop/[itemId]/page.tsx': dynamicPage,
        'app/[locale]/shop/[itemId]/page.tsx': `// @revyme-locale-route\nexport { default } from '../../../shop/[itemId]/page';\n`,
      },
      { ssg: true },
    );
    expect(prepared['app/shop/[itemId]/page.tsx']).not.toContain('generateStaticParams');
    expect(prepared['app/[locale]/shop/[itemId]/page.tsx']).not.toContain('generateStaticParams');
    expect(prepared['app/[locale]/shop/[itemId]/page.tsx']).toContain('export { default } from');
  });

  it('prepareSiteFiles auto-upgrades legacy generated app/providers.tsx to current PROVIDERS_MARKER and leaves hand-written providers alone', () => {
    const i18nConfig = {
      defaultLocale: 'en',
      locales: [
        { code: 'en', label: 'English' },
        { code: 'uk', label: 'Ukrainian' },
      ],
    };
    const oldGenerated = buildProvidersSource(i18nConfig).replace(PROVIDERS_MARKER, '@revyme-providers v6');
    const upgraded = prepareSiteFiles({
      'i18n/config.json': JSON.stringify(i18nConfig),
      'app/providers.tsx': oldGenerated,
    });
    expect(upgraded['app/providers.tsx']).toContain(PROVIDERS_MARKER);
    expect(upgraded['app/providers.tsx']).toContain('<Suspense fallback={null}>');
    expect(upgraded['app/providers.tsx']).toContain("import ukMessages from '@/messages/uk.json';");

    const handWritten = `'use client';
export function Providers({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
`;
    const untouched = prepareSiteFiles({ 'app/providers.tsx': handWritten });
    expect(untouched['app/providers.tsx']).toBe(handWritten);
  });

  it('prepareSiteFiles and buildSourceExport refresh builder-generated API routes, image helpers, and scaffold next.config.mjs while keeping custom ones', async () => {
    const oldAutoQueryRoute = `// AUTO-GENERATED by Revyme — stale query route\nexport const dynamic = 'force-dynamic';\nexport async function POST() { return Response.json({}); }\n`;
    const prepared = prepareSiteFiles({
      '_meta/cms-api-config.json': JSON.stringify({
        mode: 'api',
        apiCollections: {
          posts: {
            slug: 'posts',
            name: 'Posts',
            provider: 'directus',
            url: 'https://cms.example.invalid/items/posts',
            method: 'GET',
            itemsKey: 'data',
          },
        },
      }),
      'lib/image-utils.ts': '// stale helper',
      'scripts/optimize-images.mjs': '// stale optimizer',
      'app/api/cms/query/route.ts': oldAutoQueryRoute,
    });

    expect(prepared['app/api/cms/query/route.ts']).toContain("'use cache';");
    expect(prepared['app/api/cms/query/route.ts']).not.toContain("force-dynamic");
    expect(prepared['lib/image-utils.ts']).toContain('getUploadSrcSet');
    expect(prepared['scripts/optimize-images.mjs']).toContain('sharp');

    const oldScaffoldConfig = `const nextConfig = {\n  // Builder-generated code is runtime-correct\n  reactStrictMode: true,\n};\nexport default nextConfig;\n`;
    const exported = await buildSourceExport(
      {
        'app/page.tsx': 'export default function Page() { return <main>Hi</main>; }',
        'next.config.mjs': oldScaffoldConfig,
      },
      { name: 'refresh-test', runtimeRange: 'latest' },
    );
    expect(exported.files['next.config.mjs']).toContain('cacheComponents: true');
    expect(exported.files['next.config.mjs']).not.toContain('partialPrefetching');

    const customConfig = `export default { images: { domains: ['example.com'] } };\n`;
    const exportedCustom = await buildSourceExport(
      {
        'app/page.tsx': 'export default function Page() { return <main>Hi</main>; }',
        'next.config.mjs': customConfig,
      },
      { name: 'custom-test', runtimeRange: 'latest' },
    );
    expect(exportedCustom.files['next.config.mjs']).toBe(customConfig);
  });

  it('prepareSiteFiles strips legacy dynamicParams/dynamic/revalidate configs and wraps legacy async Page in Suspense', () => {
    const legacyDetailPage = `import PageClient from './page.client';

export const dynamicParams = true;
export const dynamic = 'force-dynamic';
export const revalidate = 60;

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <PageClient slug={slug} />;
}
`;
    const legacyApiRoute = `export const dynamic = 'force-dynamic';
export async function GET() { return Response.json({ ok: true }); }
`;

    for (const mode of [{ ssg: false }, { ssg: true }]) {
      const prepared = prepareSiteFiles(
        {
          'app/(main)/tattoos/[slug]/page.tsx': legacyDetailPage,
          'app/api/custom/route.ts': legacyApiRoute,
        },
        mode,
      );
      const outPage = prepared['app/(main)/tattoos/[slug]/page.tsx'];
      expect(outPage).not.toContain('dynamicParams');
      expect(outPage).not.toContain("dynamic = 'force-dynamic'");
      expect(outPage).not.toContain('export const revalidate');
      expect(outPage).toContain("import { Suspense } from 'react';");
      expect(outPage).toContain('<Suspense fallback={null}>');
      expect(outPage).toContain('async function __RevymePageContent');
      expect(outPage).toContain('export default function Page(props: any)');

      expect(prepared['app/api/custom/route.ts']).not.toContain("dynamic = 'force-dynamic'");
      expect(() =>
        parse(outPage, { sourceType: 'module', plugins: ['jsx', 'typescript'] }),
      ).not.toThrow();
    }
  });

  it('replaces render-time useMemo Math.random IDs in default templates and legacy components with useId()', () => {
    expect(MORPHING_TEXT_COMPONENT).not.toContain('Math.random()');
    expect(MORPHING_TEXT_COMPONENT).toContain('useId()');
    expect(VIDEO_TEXT_COMPONENT).not.toContain('Math.random()');
    expect(VIDEO_TEXT_COMPONENT).toContain('useId()');

    const legacyMorphing = `'use client';
import { useEffect, useRef, useMemo } from 'react';

export default function MorphingText() {
  const filterId = useMemo(() => 'morph-' + Math.random().toString(36).slice(2, 8), []);
  return <svg><filter id={filterId} /></svg>;
}
`;
    const prepared = prepareSiteFiles({ 'components/MorphingText.tsx': legacyMorphing });
    const out = prepared['components/MorphingText.tsx'];
    expect(out).not.toContain('Math.random()');
    expect(out).toContain('useId');
    expect(out).toContain("'morph-' + useId().replace");
    expect(() =>
      parse(out, { sourceType: 'module', plugins: ['jsx', 'typescript'] }),
    ).not.toThrow();
  });

  it('isolates usePathname/useParams inside Suspense for SmoothScroll, PageTransitions, LayoutClient, and Navbar', () => {
    const legacySmoothScroll = `'use client';
// @generated by Revyme — Smooth Scroll controller. Do not edit. @smooth-scroll v2
import { usePathname } from 'next/navigation';
export function SmoothScroll() { usePathname(); return null; }
`;
    const legacyTransitions = `'use client';
// @generated by Revyme — Page Effects controller. Do not edit. @rt-v10
import { usePathname } from 'next/navigation';
export function PageTransitions({ children }: any) { usePathname(); return <div>{children}</div>; }
`;
    const layoutClient = `'use client';
import { usePathname } from 'next/navigation';
export default function LayoutClient({ children }: { children: React.ReactNode }) {
  const __tp = __matchTemplateRoute(usePathname());
  return <div data-tp={__tp}>{children}</div>;
}
`;
    const navbar = `'use client';
import { useParams } from 'next/navigation';
import { withResponsiveProps } from '@revyme/runtime';
function Navbar({ initialVariant = 'default' }: { initialVariant?: string }) {
  const params = useParams();
  return <nav>{String(params?.category || initialVariant)}</nav>;
}
export default withResponsiveProps(Navbar);
`;

    const prepared = prepareSiteFiles({
      'app/smooth-scroll-controller.tsx': legacySmoothScroll,
      'app/(main)/page-transitions.tsx': legacyTransitions,
      'app/(main)/LayoutClient.tsx': layoutClient,
      'components/Navbar.tsx': navbar,
    });

    expect(prepared['app/smooth-scroll-controller.tsx']).toContain('<React.Suspense fallback={null}>');
    expect(prepared['app/(main)/page-transitions.tsx']).toContain('<React.Suspense fallback={null}>');
    expect(prepared['app/(main)/page-transitions.tsx']).toContain('PageTransitionsPathnameSync');

    const outLayout = prepared['app/(main)/LayoutClient.tsx'];
    expect(outLayout).toContain('<Suspense fallback={null}>');
    expect(outLayout).toContain('__RevymeLayoutPathnameObserver');
    expect(outLayout).toContain('__matchTemplateRoute(__revymePathname)');

    const outNav = prepared['components/Navbar.tsx'];
    expect(outNav).toContain('<Suspense fallback={null}>');
    expect(outNav).toContain('__RevymeNavSuspenseInner');

    for (const code of Object.values(prepared)) {
      if (typeof code === 'string' && code.includes('export ')) {
        expect(() => parse(code, { sourceType: 'module', plugins: ['jsx', 'typescript'] })).not.toThrow();
      }
    }
  });

  it('populates REVYME_ROUTE_MANIFEST in app/providers.tsx with static viewport images, #anchors, dynamic sizes, and Directus origins', () => {
    const generatedProviders = buildProvidersSource({
      defaultLocale: 'en',
      locales: [{ code: 'en', label: 'English' }],
    });

    const files = {
      'app/providers.tsx': generatedProviders,
      '_meta/cms-api-config.json': JSON.stringify({
        mode: 'api',
        apiCollections: {
          tattoos: {
            slug: 'tattoos',
            name: 'Tattoos',
            provider: 'directus',
            method: 'GET',
            headers: {},
            url: 'https://cms.example.com/items/tattoos',
            imageOptimization: {
              enabled: true,
              engine: 'directus',
              quality: 80,
              format: 'webp',
              widths: [320, 640],
            },
          },
        },
      }),
      'app/(main)/page.client.tsx': `'use client';
export default function HomePage() {
  return (
    <main>
      <img src="/uploads/hidden.jpg" style={{ display: 'none' }} />
      <img src="/uploads/hero1.jpg" style={{ width: '100%' }} />
      <img src="/uploads/below.jpg" loading="lazy" style={{ width: '400px' }} />
      <section id="portfolio">
        <img src="/uploads/anchor1.jpg" loading="lazy" style={{ width: '210px' }} />
      </section>
    </main>
  );
}`,
      'app/(main)/gallery/[category]/page.client.tsx': `'use client';
export default function GalleryPage({ items }: any) {
  return (
    <div>
      {items?.map((item: any) => (
        <img key={item.id} src={\`https://cms.example.com/assets/\${item.img.id}\`} style={{ width: '210px' }} />
      ))}
    </div>
  );
}`,
    };

    const prepared = prepareSiteFiles(files);
    const outProviders = prepared['app/providers.tsx'];
    expect(outProviders).toContain('/uploads/hero1.jpg');
    expect(outProviders).not.toContain('/uploads/hidden.jpg');
    expect(outProviders).toContain('"portfolio":[{"src":"/uploads/anchor1.jpg"');
    expect(outProviders).toContain('"/gallery/[category]":{"sizes":"210px"}');
    expect(outProviders).toContain('"origin":"https://cms.example.com"');

    // Hand-written providers without generated marker or placeholder remain untouched
    const customFiles = {
      ...files,
      'app/providers.tsx': `'use client';\nexport function Providers({ children }: any) { return children; }`,
    };
    const customPrepared = prepareSiteFiles(customFiles);
    expect(customPrepared['app/providers.tsx']).not.toContain('REVYME_ROUTE_MANIFEST');
  });
});

