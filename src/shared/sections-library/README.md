# Sections library

Source-level section blueprints for the Insert panel and the agent tools, plus
the adaptive layer built on top of them: base layouts, variation axes and a
catalogue of section patterns.

```
types.ts                        SectionBlueprint / SectionCategory
index.ts                        registry (SECTION_BLUEPRINTS), wrapBlueprintInPage, isLayoutBlueprint
blueprints/*.ts                 4 art-directed blueprints (literal styles, Google fonts)
blueprints/layouts/build.ts     emitter: a small node tree -> page-dialect JSX
blueprints/layouts/index.ts     the 13 base layouts, declared with that emitter
axes.ts                         BASE_LAYOUTS, VARIATION_AXES, formatLayoutGuide()
patterns.ts                     20 section patterns -> base layout + axes (listSectionPatterns)
tokens.ts                       missingDesignTokens(): the token pre-check inserters run
```

## Two kinds of blueprint

| | Art-directed (`header-*`, `hero-*`) | Base layouts (`layout-*`, category `layout`) |
|---|---|---|
| Styles | literal colours / px | design tokens only |
| Fonts | Google families, loaded on insert | via the typography presets |
| Responsive | none | `responsive={{ tablet: {...}, mobile: {...} }}` |
| Insert path | raw descriptor tree (unchanged) | fragment ingestion |
| Extra fields | - | `baseLayout`, `axes`, `slots`, `responsiveOverrides` |

`isLayoutBlueprint(blueprint)` (true when `baseLayout` is set) is the switch
every insert path uses.

## How a layout binds typography

Every text node writes the preset's tokens explicitly, starting with the
marker `fragments.insert` matches:

```jsx
fontFamily: 'var(--typo-h1-font)', fontSize: 'var(--typo-h1-size)', ...
```

`resolvePresetForNode` (packages/automation-core/src/operations/fragments.ts)
sees the `--typo-<name>-font` reference, binds the whole preset and adds the
preset's `size-md` / `size-sm` tiers as `@media` rules. The editor insert path
does not run ingestion, which is why the source spells out the rest of the set
too: both paths paint the same. No extra attribute is needed; the presets are
`display`, `h1`-`h6`, `text-large`, `body`, `text-small`.

## How `responsive` reaches a page (and never as an attribute)

The attribute is authoring-only. Each insert path lowers it:

- **MCP `sections.insert`** calls `fragmentsInsertOperation.execute` with the
  blueprint source: id minting against the page, style auto-healing, preset
  binding, `@media` bands keyed by the page's viewports, standard viewport
  completion.
- **In-app `insert_section`** builds the same tree with
  `blueprintToFragmentTree` (real parser, fresh ids, `responsiveOverrides`
  attached per node) and hands it to `insert_fragment`, which writes one
  `updateContainerStyle` band per breakpoint.
- **Editor paste path** (`insertSectionBlueprint`): the page parser drops the
  attribute, so `blueprintToClipboardNodes` reads `blueprint.responsiveOverrides`
  and carries it as `responsiveBands` on the clipboard nodes; the paste engine
  re-injects the bands under the new ids, exactly as it does for a duplicate.
  Band widths come from the active page's viewports (`breakpointBandWidth`).
- **Editor drag path** (`blueprintToToolbarItem`): `NewNodeDescriptor` has no
  band channel, so a dragged layout lands with its desktop styles only. The
  attribute is still dropped (it never reaches the page); the drop is traced as
  `section-insert:drag-responsive-bands-dropped`. The Sections tab of the
  Insert panel is currently hidden in the UI, so the click / agent paths are
  the live ones.

`responsiveOverrides` is rendered from the same tree as `source`;
`sections-layouts.test.ts` asserts it equals what ingestion reads back.

## Tokens: required, no literal fallbacks

The layouts reference the starter tokens by name and refuse to insert into a
project whose `app/globals.css` does not define them (`TOKENS_MISSING` on MCP,
an `isError` result in-app, both listing the missing names). `var(--x, fallback)`
was rejected: the oracle's spacing rule accepts a single token or a
token-with-token-fallback only (`SPACING_UNIT_NOT_PX`), `UNKNOWN_TOKEN` flags a
missing token whatever the fallback is, and a literal fallback would pin one
palette. `maxWidth` is the one structural value written in px (`1200px`): the
oracle's `MINMAX_SIZE_UNIT` rule does not accept `var()` in min/max sizes, so
`--container-max-main` cannot be referenced there.

## Guard rails

- `src/code/oracle/sections-blueprints.test.ts` - every blueprint is
  oracle-clean, one section root, unique ids.
- `src/code/oracle/sections-layouts.test.ts` - tokens only, preset-bound text,
  tier tokens per breakpoint, data equal to the source, oracle-clean after a
  real `fragments.insert`, guide size and coverage, pattern catalogue.
- `src/canvas/section-insert.test.ts`, `src/ai/agent/tools/built-ins.test.ts`,
  `packages/automation-core/test/capabilities/sections-layouts.test.ts` - the
  three insert paths.
