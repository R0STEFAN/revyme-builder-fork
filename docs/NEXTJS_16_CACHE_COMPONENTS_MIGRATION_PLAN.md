# Next.js 16 `cacheComponents: true` (`'use cache'`) Migration Plan for Revyme Builder

> **Target audience:** Autonomous coding agent / engineer executing the optional full migration to Next.js 16 Cache Components.
> **Prerequisite status (already completed):**
> - `buildCmsRevalidateRouteHandler()` in `src/code/project/source-export.ts` already uses the Next.js 16 two-argument `revalidateTag(tag, profile)` signature (defaulting to `'max'` or `{ expire: 0 }` when `immediate: true`), and supports granular `collection` / `slug` invalidation via `cms:<collection>` and `cms:<collection>:<slug>` tags.
> - Server CMS `fetch(...)` calls in `src/code/project/cms-seo.ts`, `src/code/project/cms-page-ops.ts`, `src/code/project/source-export.ts`, and `src/code/generation/sitemap-gen.ts` already attach `next: { revalidate, tags: ['cms', 'cms:<collection>', ...] }`.
> - `src/preview-sandbox/main.tsx` already stubs `cacheLife`, `cacheTag`, `updateTag`, and `refresh` in `MODULE_MAP['next/cache']`.

---

## 1. Objective & Architectural Constraints

Next.js 16 introduces **Cache Components** (`cacheComponents: true` in `next.config.*`), which makes all App Router routes, components, and `fetch()` calls **dynamic by default** and moves caching to explicit opt-in via `'use cache'`, `cacheLife()`, and `cacheTag()`.

Enabling `cacheComponents: true` without migrating the builder's code generators will cause **two critical failures**:
1. **Build/runtime errors:** Next.js 16 forbids legacy route segment exports (`export const dynamic`, `export const revalidate`, `export const fetchCache`, and legacy segment flags) when `cacheComponents: true` is active, and rejects uncached async data access outside `<Suspense>`.
2. **Silent load regressions against Headless CMS APIs:** Without `'use cache'` around CMS fetches (or if wrapped only in `<Suspense>` without `'use cache'`), every incoming page request will hit Directus / Strapi / Baserow / custom REST endpoints directly.

### Core Invariants to Preserve
- **Static Export (`output: 'export'`) Compatibility:** `cacheComponents: true` is **not** compatible with `output: 'export'` (used when `format === 'ssg'` in `packages/automation-core/src/operations/export.ts`). `cacheComponents: true` must **only** be enabled for Node/Server Next.js targets (Dynamic and Hybrid SSR/ISR modes), never alongside `output: 'export'`.
- **Never call runtime APIs inside `'use cache'`:** Functions or components marked `'use cache'` must **never** call `await params`, `await searchParams`, `cookies()`, or `headers()`. Always resolve `params` / `headers()` / `searchParams` **outside** the cached scope and pass primitive/serializable values as arguments.
- **Keep `page.client.tsx` untouched for the canvas parser:** All `'use cache'`, `cacheLife`, `cacheTag`, and `<Suspense>` orchestration must live in server files (`page.tsx`, `layout.tsx`, `route.ts`, `sitemap.ts`, or generated `lib/` helpers), **not** inside `'use client'` canvas-editable files.
- **No silent load regressions:** Every external API CMS fetch (including `GET` and `POST` methods, metadata fetches, index/detail fetches, `/api/cms/query`, and `sitemap.ts` API fetches) must remain cached via `'use cache'` + `cacheLife(...)` + `cacheTag(...)`.

---

## 2. Step-by-Step Implementation Plan

### Step 1: Gate `cacheComponents: true` in `next.config.mjs` Generation

**Files:**
- `src/code/project/source-export.ts` (`NEXT_CONFIG`, `buildSourceExport`, `PrepareSiteFilesOptions`)
- `packages/automation-core/src/operations/export.ts` (`exportGenerateOperation`, lines ~563-576)

**Actions:**
1. In `src/code/project/source-export.ts`:
   - Keep `NEXT_CONFIG` (or parameterize via `buildNextConfig({ isStaticExport?: boolean; cacheComponents?: boolean }): string`):
     - When `isStaticExport` is `false` (default server/dynamic/hybrid Node build), emit:
       ```js
       const nextConfig = {
         reactStrictMode: true,
         cacheComponents: true,
         partialPrefetching: true,
         typescript: { ignoreBuildErrors: true },
       };
       ```
     - Per official Next.js 16 documentation (`nextjs.org/docs/app/api-reference/config/next-config-js/cacheComponents`), setting `partialPrefetching: true` alongside `cacheComponents: true` prevents Next.js 16.4+/16.5 warning logs and enables static shell prefetching. Verify against the installed `next` version during Step 7's real `next build` matrix.
   - In `buildSourceExport(...)` (`src/code/project/source-export.ts`), pass `{ ssg: opts.ssg }` consistently and ensure `next.config.mjs` only enables `cacheComponents: true` when not emitting `output: 'export'`.
2. In `packages/automation-core/src/operations/export.ts`:
   - For `isSsg` (`format === 'ssg'`, which sets `output: 'export'`), ensure `cacheComponents: true` is **not** injected (or explicitly omit it / set `cacheComponents: false` if `NEXT_CONFIG` includes it).

---

### Step 2: Remove Incompatible Route Segment Exports (`dynamic`, `dynamicParams`)

When `cacheComponents: true` is active, `export const dynamic = 'force-dynamic'` and `export const dynamicParams = true` (when treated as legacy segment config) cause validation errors or conflict with Cache Components.

**Files & Changes:**
1. **`src/code/project/source-export.ts` — `buildCmsQueryRouteHandler()` (~line 409):**
   - Remove `export const dynamic = 'force-dynamic';`.
   - Because `POST(req)` and `GET(req)` read request input (`req.json()`, `req.url`), Next.js 16 automatically treats the route handler as dynamic per request, while upstream fetches inside will use a `'use cache'` helper (see Step 3).

2. **`src/code/generation/sitemap-gen.ts` — `generateSitemapCode()` (~line 206):**
   - Remove `export const dynamic = 'force-dynamic';`.
   - Keep `await headers()` inside `sitemap()` when `!isStaticExport` (calling `headers()` already opts the route into request-time execution under Cache Components).
   - **Important for `output: 'export'` (`ssg`):** If `sitemap.ts` is used in a static export (`output: 'export'`), `await headers()` and `export const dynamic = 'force-dynamic'` both fail `output: 'export'`. Add an option `isStaticExport?: boolean` (or omit `headers()` fallback when `NEXT_PUBLIC_SITE_URL` is used in static export mode) if `ssg` ZIP exports are built directly with `next build`.

3. **`src/code/generation/robots-gen.ts` — `generateRobotsCode()` (~line 105):**
   - Remove `export const dynamic = 'force-dynamic';`.
   - `await headers()` already makes it dynamic at request time; handle static-export mode cleanly if `isStaticExport` is true.

4. **`src/code/generation/llms-gen.ts` — `generateLlmsRouteCode()` (~line 166):**
   - Remove `export const dynamic = 'force-dynamic';`.
   - `GET(request?: Request)` already reads `request?.headers`, which makes the handler request-time under Cache Components.

5. **`src/code/project/cms-seo.ts` — `buildCmsDetailServerWrapper()`, `ensureDynamicRouteStaticParams()`, `stripGenerateStaticParams()` (~lines 502, 672, 1284, 1371):**
   - Remove `export const dynamicParams = true;` when targeting `cacheComponents: true` (verify against the exact installed Next.js 16 version whether `dynamicParams` triggers a `cacheComponents` validation error; in Next.js 16 with `cacheComponents: true`, routes without `generateStaticParams` or with partial `generateStaticParams` handle unknown slugs dynamically at runtime via `<Suspense>` fallback without needing `dynamicParams = true`).
   - Update `stripGenerateStaticParams` (`cms-seo.ts` lines 1365-1372) so it no longer appends `export const dynamicParams = true;`.

---

### Step 3: Refactor All CMS Server Fetches to `'use cache'` + `cacheLife` + `cacheTag` + `<Suspense>`

This is the core migration step that prevents both prerender errors and uncached CMS traffic spikes.

#### Helper Pattern for Mapping Numeric TTLs to `cacheLife`
Since `ApiCollectionConfig` stores numeric `cacheMaxAge` (seconds, default `14400`) and `revalidateTtl` (seconds, default `60`), emit inline `cacheLife` object calls:
```ts
cacheLife({
  stale: Math.min(300, revalidateSec),
  revalidate: revalidateSec,
  expire: Math.max(revalidateSec * 4, 86400),
});
```
*(If `revalidateSec === 0`, do **not** wrap in `'use cache'` — let it execute dynamically at request time, or use `cacheLife({ stale: 0, revalidate: 0, expire: 0 })` only if needed; skipping `'use cache'` when TTL is `0` is cleaner and avoids unnecessary cache entries.)*

#### 3.1 `src/code/project/cms-seo.ts` (`buildCmsDetailServerWrapper`)
Currently, `generateMetadata` (~line 427) and `Page` (~line 504) call `await params` and `await fetch(endpoint, { ..., next: { revalidate, tags } })` inline.

**Target generated structure for API collections:**
1. Import `{ cacheLife, cacheTag } from 'next/cache';` and `{ Suspense } from 'react';`.
2. Extract a shared cached fetcher function:
   ```ts
   async function getCmsDetailItem(slug: string, lang?: string) {
     'use cache';
     cacheLife({ stale: 300, revalidate: ${revalidate}, expire: ${Math.max(revalidate * 4, 86400)} });
     cacheTag('cms', 'cms:${collection}', \`cms:${collection}:\${slug}\`);

     const endpoint = ${buildEndpointExpr(false)};
     const res = await fetch(endpoint, {${methodLine}
       headers: ${headersCode},
       signal: AbortSignal.timeout(10000),
     });
     if (res.status === 404) return { status: 404 as const, item: null };
     if (!res.ok) {
       throw new Error(\`Failed to fetch CMS detail for \${slug}: \${res.status} \${res.statusText}\`);
     }
     const json = await res.json();
     const item = ${itemExtract};
     return { status: item ? (200 as const) : (404 as const), item };
   }
   ```
   - **Bonus fix:** Because `'use cache'` caches the function's return value (not just `GET` fetch), collections configured with `method: 'POST'` will now also be properly cached!
   - **Error handling:** Handle `try/catch` in `generateMetadata` (falling back to `seoDefaults` on error) and in `Page` / inner async component (calling `notFound()` when `status === 404`). Notice that `notFound()` should be called **outside** `'use cache'`.
3. Separate dynamic `params` reading from the static shell using `<Suspense>`:
   ```tsx
   async function CmsDetailContent({ params }: { params: Promise<{ slug: string; lang?: string }> }) {
     const { slug, lang } = await params;
     const { status, item } = await getCmsDetailItem(slug, lang);
     if (status === 404 || !item) notFound();
     ${pageReturn}
   }

   export default function Page({ params }: { params: Promise<{ slug: string; lang?: string }> }) {
     return (
       <Suspense fallback={null}>
         <CmsDetailContent params={params} />
       </Suspense>
     );
   }
   ```
   - Check `generateMetadata`: `generateMetadata` in Next.js 16 can `await params` and call `await getCmsDetailItem(slug, lang)` directly without `<Suspense>`.
   - **Also check local JSON detail wrapper** (`cms-seo.ts` lines 674-685): `export default async function Page({ params })` awaits `params` and calls `notFound()` without `<Suspense>`. Under `cacheComponents: true`, if `generateStaticParams` is stripped (Dynamic mode), `await params` inside `Page` must be wrapped in `<Suspense>` (move the `await params` + lookup into `<CmsLocalDetailContent params={params} />` inside `<Suspense fallback={null}>`).

#### 3.2 `src/code/project/cms-page-ops.ts` (`buildCmsIndexServerWrapper` & `orchestrateServerFetchForQueries`)
1. **`buildCmsIndexServerWrapper()` (~lines 1151-1250):**
   - Import `{ cacheLife, cacheTag } from 'next/cache';` (and `{ Suspense } from 'react';` if `params` is present in `fnParamStr`).
   - Extract:
     ```ts
     async function getCmsIndexItems() {
       'use cache';
       cacheLife({ stale: 300, revalidate: ${revalidate}, expire: ${Math.max(revalidate * 4, 86400)} });
       cacheTag('cms', 'cms:${collectionSlug}');
       const res = await fetch(\`${fetchUrl}\`, {${methodLine}
         headers: ${headersCode},
         signal: AbortSignal.timeout(10000),
       });
       if (!res.ok) {
         throw new Error(\`Failed to fetch CMS index for ${collectionSlug}: \${res.status} \${res.statusText}\`);
       }
       const json = await res.json();
       return ${itemsExtract};
     }
     ```
   - `Page` awaits `getCmsIndexItems()` (and if `params` is awaited inside `Page`, wrap the inner async component in `<Suspense fallback={null}>`).
2. **`orchestrateServerFetchForQueries()` (~lines 968-1143):**
   - Generate a `'use cache'` helper `fetchCmsDataset_${idx}(routeParams: Record<string, any>)` (or generic `fetchCmsDataset(url: string, collection: string, ...)` with `'use cache'`, `cacheLife(...)`, `cacheTag('cms', 'cms:' + source)`).
   - Resolve `routeParams = params ? await params : {}` **outside** the cached helper (inside an async child component `<PageContent params={params} />` wrapped in `<Suspense fallback={null}>` when `params` is accessed, so dynamic routes never fail Cache Components validation).
   - Note: Keep `injectCmsDatasetsIntoClientPage()` and `page.client.tsx` contracts unchanged (`<PageClient cmsDatasets={cmsDatasets} />`).

#### 3.3 `src/code/project/source-export.ts` (`buildCmsQueryRouteHandler`)
Currently lines 552-587 run `fetch(targetUrl.toString(), { ..., next: { revalidate: config.revalidateTtl ?? 60, tags: [...] } })`.
- Extract an async helper inside `app/api/cms/query/route.ts`:
  ```ts
  import { cacheLife, cacheTag } from 'next/cache';

  async function fetchCachedUpstream(
    collection: string,
    targetUrlStr: string,
    method: string,
    headers: Record<string, string>,
    revalidateTtl: number,
  ) {
    'use cache';
    cacheLife({
      stale: Math.min(60, revalidateTtl),
      revalidate: revalidateTtl,
      expire: Math.max(revalidateTtl * 4, 3600),
    });
    cacheTag('cms', `cms:${collection}`);

    const res = await fetch(targetUrlStr, {
      method,
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      return { ok: false as const, status: res.status };
    }
    const json = await res.json();
    return { ok: true as const, json };
  }
  ```
- In `handleQuery(...)`, if `(config.revalidateTtl ?? 60) === 0`, fetch directly without cache; otherwise call `fetchCachedUpstream(...)`.

#### 3.4 `src/code/generation/sitemap-gen.ts` (`generateSitemapCode`)
- Import `cacheLife, cacheTag` from `'next/cache'` when `cmsCollections` contains at least one `apiConfig?.endpoint`.
- Extract per-collection fetch into a `'use cache'` helper:
  ```ts
  async function fetchSitemapCollection_${i}() {
    'use cache';
    cacheLife('hours');
    cacheTag('cms', ${JSON.stringify(`cms:${col.collection}`)});
    const res = await fetch(${JSON.stringify(endpoint)}, { headers: ${headers} });
    if (!res.ok) return [];
    return res.json();
  }
  ```
- Call `fetchSitemapCollection_${i}()` inside `sitemap()` (leaving `await headers()` outside `'use cache'`).

---

### Step 4: Verify Localized Routing (`app/[lang]/layout.tsx` & `proxy.ts`)

**Files:**
- `src/code/project/localized-site-export.ts`
- `src/code/project/locale-route-ops.ts`

**Actions:**
1. Inspect `transformRootLayout()` (`src/code/project/localized-site-export.ts`, lines 219-275):
   - Currently `RootLayout` does `const { lang } = await params;` directly at the top of `app/[lang]/layout.tsx` and pairs it with `generateStaticParams()`.
   - Test with a real `next build` under `cacheComponents: true`! In Next.js 16, if a dynamic route under `[lang]` (or an uncached child page) accesses runtime data, verify whether `{children}` in `app/[lang]/layout.tsx` needs `<Suspense>` wrapping or whether `generateStaticParams` covering all `locales` satisfies Next.js 16's static shell validation.
2. Check `buildProxySource()` (`src/code/project/localized-site-export.ts`, line 316):
   - Remove the legacy `export const middleware = proxy;` alias if Next.js 16 emits deprecation warnings or errors on `middleware` exports inside `proxy.ts`; keep `export default function proxy(request: NextRequest)` (and optionally `export function proxy(...)`).

---

### Step 5: Optional Schema / UI Enhancements for `cacheLife` Profiles

**Files:**
- `src/code/project/cms-api-config.ts` (`ApiCollectionConfig`)
- `packages/automation-core/src/operations/cms-api.ts` (`apiCollectionConfigSchema`)
- `src/editor/left-toolbar/panels/cms/ApiResourceModal.tsx`

**Actions:**
1. Optionally add `cacheLifeProfile?: 'seconds' | 'minutes' | 'hours' | 'days' | 'weeks' | 'max'` to `ApiCollectionConfig` and `apiCollectionConfigSchema`, keeping `cacheMaxAge` (seconds) as backward-compatible default (`14400`).
2. Surface the webhook URL (`/api/revalidate`), expected secret env var (`REVALIDATION_SECRET`), and collection tag (`cms:<slug>`) in `ApiResourceModal.tsx` so users wiring Directus / Strapi / Baserow webhooks can copy the exact payload (`{ "collection": "<slug>", "immediate": true }`).

---

### Step 6: Sync Cloud Backend & Local Build Server (External / Sibling Services)

Check and mirror the exact `NEXT_CONFIG`, `revalidateTag`, and `'use cache'` changes in any sibling backend repositories/services that handle:
- Cloud source export (`backend/src/services/export-project.ts` referenced in `source-export.ts` comments)
- Cloud build/deploy (`backend/src/services/build-project.ts`)
- Local server build handler behind `/api/local-server/:projectId/build` (used by `src/backend/local-server-client.ts` and `src/editor/header/LocalServerDropdown.tsx`).

---

### Step 7: Update Unit Tests & Run Real `next build` E2E Verification

1. **Update existing Vitest suites** whose assertions match pre-Cache-Components output:
   - `src/code/project/__tests__/source-export-clean.test.ts` (line 81: `export const dynamic = 'force-dynamic'`)
   - `src/code/project/__tests__/source-export-modes.test.ts` (lines 71, 162, 392, 560-563, 749-753)
   - `src/code/project/cms-seo.api.test.ts` (lines 77-81)
   - `src/code/project/cms-page-ops.api.test.ts` (lines 70-75, 100-104)
   - `src/code/project/__tests__/cms-config-migration.test.ts` (lines 72, 81)
   - `src/code/generation/sitemap-gen.test.ts` (lines 85-89)
   - `src/code/generation/robots-gen.test.ts` & `src/code/generation/llms-gen.test.ts` (check for `export const dynamic`)
   - `src/code/project/localized-site-export.test.ts`
2. **Real `next build` Verification Matrix (CRITICAL):**
   Export a real test project (containing static pages, local CMS index+detail, API CMS index+detail + `data-query-config` + pagination, `sitemap.ts`, `robots.ts`, `llms.txt`, and multi-locale `i18n/config.json`) and run `npm install && npm run build` with `next@^16` across all 3 export modes:
   - **Dynamic Server mode** (`ssg: false`, `cacheComponents: true`)
   - **Hybrid SSG mode** (`ssg: true` without `output: 'export'`, `cacheComponents: true`)
   - **Static HTML Export mode** (`format: 'ssg'` with `output: 'export'`, `cacheComponents: false`)
   Verify:
   - Zero `next build` errors about `dynamic` / `revalidate` / `fetchCache` / `Uncached data outside <Suspense>`.
   - Zero TypeScript errors when running `npx tsc --noEmit` inside the exported project (even with `ignoreBuildErrors: true` disabled temporarily for verification).
   - `curl` / HTTP test against `next start`: repeated hits to a cached CMS detail/index route do **not** trigger repeated upstream HTTP requests to a mock CMS server until `POST /api/revalidate` is called with `{ collection, immediate: true }` (or `{ tag }`).
   - Run full repo checks: `npm run verify`.
