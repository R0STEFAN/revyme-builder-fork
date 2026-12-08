---
name: revyme-code-components
description: "Create interactive React Code Components (codeComponents.* with /** @controls */ and @revyme/runtime) and project code overrides/custom scripts (overrides.*, customCode.*, codeFiles.*). Never use codeFiles.submit on visual canvas pages."
---

# Revyme Code Components & Custom Code

Use this skill for **Hybrid Code Sections** (rich interactive showcases, bento/carousel sections, stateful calculators, filterable grids) and custom React widgets (3D canvases, charts, HOC overrides, head/body scripts) alongside Canvas JSX + CSS classes and Design Components:
- **Canvas JSX + CSS classes** (`fragments.insert({ jsx, css })`, `cssRules.batchSet`, `classes.*`) for layout and editorial sections.
- **Design Components** (`components.extract`, `variants.create`) for multi-variant reusable primitives.
- **Hybrid Code Components** (`@section true`, `data-prop`, `slot` controls) freely for rich interactive sections.

---

## Strict Boundary Rules

1. **NEVER use `codeFiles.submit` on visual pages (`page.client.tsx`, `LayoutClient.tsx`) or Design Components.** Canvas files must always be edited through `fragments.insert`, `fragments.replace`, `styles.set`, `text.set`, or `nodes.*`.
2. `codeFiles.submit` is strictly reserved for **Code Components** (`components/*.tsx` carrying `/** @controls { ... } */`) and non-canvas configuration files.
3. Read existing source files ONLY through `codeFiles.read`, `codeFiles.list`, or `codeFiles.search` — never read raw workspace/build caches via shell commands.

---

## 1. Authoring Code Components (`codeComponents.*`) & Hybrid Sections
Every Code Component created via `codeComponents.create` or submitted via `codeFiles.submit` must include:
- `'use client';` directive at the top
- Sizing docblocks:
  - For **Hybrid Code Sections** (full-bleed fluid sections): `/** @section true */`, `/** @defaultWidth 100% */`, and `/** @defaultHeight auto */`
  - For fixed-size widgets: numeric `/** @defaultWidth 400 */` and `/** @defaultHeight 300 */`
- Inspector property controls schema: `/** @controls { "propName": { "type": "text", "label": "Label", "default": "Value" } } */` (also supports `slot` controls with `"slotMax": 1 | "infinite"`, `objectList`, `imageList`, `font`, `group`, `transition`)
- Root wrapper wrapped with `withResponsiveProps` imported from `@revyme/runtime`, forwarding `className` and carrying `data-id="root"`
- Optional inline editing & live context:
  - Put `data-prop="propName"` on rendered text elements for locale-aware inline canvas editing.
  - Live `next-intl` (`useTranslations`, `useLocale`), `@/cms/*.json` data imports, `clsx`, and `lucide-react` are natively supported in both the canvas and project exports.
- List and inspect existing Code Components with `codeComponents.list` and `codeComponents.get`.
- After creating a Code Component, place it on any page via `fragments.insert` (`<MySection title="..." />`) or `components.instance.create`.

## 2. Overrides & Global Custom Code (`overrides.*`, `customCode.*`)
- Manage React Higher-Order Component overrides: `overrides.list`, `overrides.create`, `overrides.set`, `overrides.remove`.
- Inject site/page `<head>` or `<body>` custom snippets: `customCode.get`, `customCode.set`.

## 3. Useful Reference Discovery
Call `meta.tools({ names: ["codeComponents.create", "overrides.create"] })` to inspect exact schema-validated boilerplate examples before writing custom TSX.
