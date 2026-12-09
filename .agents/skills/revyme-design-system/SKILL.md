---
name: revyme-design-system
description: "Author and maintain Revyme Design System assets: CSS design tokens (tokens.*), Google/custom fonts (fonts.*), responsive typography presets (typography.*), dimension presets (presets.*), reusable Design Components and variants (components.*, variants.*, slots.*), and responsive breakpoint overrides (viewports.*)."
---

# Revyme Design System & Components

Use this skill when creating a coherent brand system, extracting reusable Design Components, adding hover/responsive variants, or configuring multi-viewport responsive rules.

For quick standalone sections or one-off UI edits without tokens/components, use `revyme-quick-ui` instead.

---

## 1. Tokens (`tokens.*`)
- Inspect existing variables: `tokens.list`, `tokens.get`, `tokens.usage`. New projects ship a complete system: colors with a dark theme, spacing scale and section rhythm with `-md` / `-sm` levels, radius, shadows, container widths.
- Create or update one token: `tokens.set` (`{ name, value, darkValue?, category? }`).
- Retheme in one call: `tokens.batchSet` (`{ tokens: [{ name, value, darkValue?, category? }] }`) validates the whole batch and then writes `app/globals.css` once. Prefer it over many `tokens.set` calls when changing the palette or scale.
- Validate and refactor: `tokens.validate`, `tokens.rename`, `tokens.remove`.

## 2. Fonts & Typography SSOT (`fonts.*`, `typography.*`)
- Search and load fonts: `fonts.catalog`, `fonts.import`, `fonts.workspace.add`, `fonts.preload`.
- Inspect the presets the project ships (`display`, `h1`–`h6`, `text-large`, `body`, `text-small`, each with tablet and mobile levels): `typography.list`, `typography.get`.
- Create or edit one preset: `typography.set`.
- Change fonts, color or scale across presets in one call: `typography.batchUpdate` (`{ displayFont?, bodyFont?, color?, darkColor?, scale?, weight?, names? }`) keeps every preset's responsive levels.
- Apply or detach presets on nodes: `typography.apply`, `typography.detach`.
- Note: `fragments.insert` binds matching `--typo-<name>-*` presets automatically when `preset="h2"` or semantic typography attributes are provided.

## Workflow: Inspect → Patch → Build
1. Read the design system the project already has (`tokens.list`, `typography.list`).
2. If the brief needs another palette, fonts or rhythm, patch the existing tokens and presets (`tokens.batchSet`, `typography.batchUpdate`) rather than creating parallel ones.
3. Build on them: inline styles reference the tokens, sections start from the base layouts (`sections.list` kind `layouts` / `patterns` / `guide`), and each node that changes layout carries `responsive={{ tablet: { ... }, mobile: { ... } }}` in the same `fragments.insert` / `fragments.replace` call, using the `-md` / `-sm` token level for each breakpoint.
4. Verify with `observe.audit`, which checks every viewport by default.

## 3. Dimension Presets (`presets.*`)
- Create or batch-create reusable spacing/size tokens: `presets.set`, `presets.batchSet`, `presets.folders.create`.
- Apply dimension presets to node properties: `presets.apply`, `presets.list`.
- Note: Dimension preset tokens use concrete `px` values for deterministic token calculation, whereas inline node styles accept `px`, `rem`, `em`, `%`, `clamp()`, etc.

## 4. Design Components, Variants & Slots (`components.*`, `variants.*`, `slots.*`)
- Inspect components cleanly in one call: `components.list`, `components.get`. For Design Components, `components.get({ name })` returns `rootNodeId` and the full internal `nodes` tree (`id`, `type`, `name`, `parentId`, `children`, `styles`, `variantStyles`, `textContent`, `variantTexts`, `hiddenOnVariants`) without reading raw TSX. (`nodes.get` on a component file also accepts `'root'` as an alias for the component root and includes `variantStyles`, `variantTexts`, and `hiddenOnVariants`.)
- Convert an existing canvas node tree into a reusable Design Component: `components.extract` (`{ nodeId, name }`), or scaffold fresh via `components.create`.
- Place or manage instances: `components.instance.create`, `components.instance.props.get`, `components.instance.props.set`, `components.replace`, `components.detach`.
- Expose customizable properties: `components.variables.create`, `components.variables.rename`, `components.variables.remove`.
- Add interaction/design variants (`hover`, `pressed`, named states): `variants.list`, `variants.create`, `variants.rename`, `variants.visibility.set`, `variants.remove`.
- Edit variant styles, layout, and text directly: `styles.set`, `styles.get`, `styles.remove`, `layout.set`, `text.set`, and `text.get` all accept optional `variantName` (e.g. `'hover'`, `'compact'`, `'default'`). Variant style writes automatically route layout props (`width`, `height`, `gap`, `flexDirection`, etc.) to inline style ternaries (`conditionalStyles`), visual styles to Framer Motion `variants`, normalize `boxShadow: 'none'` -> `'0 0 0 rgba(0, 0, 0, 0)'`, and keep `default` inline styles in sync with `variants.default`.
- Connect child slots inside components: `slots.list`, `slots.connect`, `slots.disconnect`, `slots.reorder`.

## 5. Responsive Viewports (`viewports.*`)
- List configured breakpoints: `viewports.list`. New pages created via `pages.create` or expanded via `fragments.insert` use the **Start Model** (`Desktop 1200px`, `Tablet`: `designWidth 810` / `width 1199`, `Mobile`: `designWidth 390` / `width 809`), so canvas tiles render at `810px`/`390px` while `@media (max-width: 809px)` covers real phones up to `809px`.
- Override node layout/styles at a specific breakpoint without breaking primary Desktop styles: `viewports.setOverride` (`styles.set` and `cssRules.*` accept strict `breakpoint` names/widths — never `vpWidth`).
- Class rules written via `cssRules.set` / `cssRules.batchSet` automatically place base rules above class `@media` blocks and sort `@media (max-width: Npx)` blocks descending (`810px` → `640px` → `420px`).
