# План покращення адаптивності, аудиту та стартової дизайн-системи в Revyme

**Дата:** 2026-12-07  
**Референс:** архітектура Lumos-стартера та canvas-покриття у Stacki (`D:\Stacki\stacki`)  
**Цільова система:** Revyme Website Builder (`packages/automation-core/`, `src/code/`, `src/ai/`, `.agents/skills/`)

---

## 1. Контекст і діагностика проблеми

Порівняння поведінки агентів у Stacki та Revyme виявило три системні причини, через які в Revyme часто «випадає» адаптивність і стартова дизайн-якість:

1. **Розірваний цикл вставки верстки й адаптивності (`fragments.insert` vs `viewports.setOverride`)**:
   - Внутрішній JSON-інструмент `insert_fragment` (`src/ai/agent/tools/insert-fragment.ts`) має поле `responsive` на вузлах, тоді як зовнішній MCP-інструмент `fragments.insert` (`packages/automation-core/src/operations/fragments.ts`) і JSX-парсер `packages/automation-core/src/ingestion/jsx.ts` (`IngestedNode` у `tree.ts`) **не приймають per-breakpoint оверрайдів всередині JSX**.
   - Через це агент змушений спочатку вставляти Desktop-розмітку, а потім окремо викликати `viewports.setOverride` для кожного `nodeId` і кожного брейкпоінту — і часто зупиняється після першого кроку.
2. **Desktop-only аудит і скріншоти за замовчуванням**:
   - `observe.audit` і `observe.screenshot` (`packages/automation-core/src/operations/observe.ts`) через `resolveTargetViewport` за замовчуванням перевіряють тільки `'desktop'` (`1200px`).
   - Вбудовані `audit_design` (`src/ai/agent/tools/read.ts`) та `get_screenshot` (`src/ai/agent/tools/screenshot.ts`) дивляться тільки `'active'` в'юпорт.
   - Пост-батч аудит у `src/ai/agent/tools/batch.ts` перевіряє інші в'юпорти лише тоді, коли батч сам торкався `viewport` або `@media`. У результаті зламаний `390px` макет не викликає жодного попередження.
3. **Бідна стартова дизайн-система і «Fast-Path без токенів і в'юпортів»**:
   - Стартовий `DEFAULT_TOKENS_CSS` (`src/code/project/project-fs.ts`) містить мінімальний набір токенів (`heading`/`body` без `-md`/`-sm` рівнів, лише 4 `--space-*` токени) і не має системної шкали на кшталт Lumos (`D:\Stacki\stacki\studio\test\fixtures\site\src\styles\base.css`).
   - Системні інструкції (`src/ai/instructions/shared-writer.ts`, `.agents/skills/revyme-quick-ui/SKILL.md`, `meta.guide` у `packages/automation-core/src/registry.ts`) прямо радять агенту пропускати токени, пресети та `viewports.setOverride`.

---

## 2. Дорожня карта по фазах

| Фаза | Назва | Пріоритет | Очікуваний результат |
|---|---|---|---|
| **Фаза 1** | **Inline `responsive` у `fragments.insert` / `fragments.replace`** | P0 | Агент передає desktop + tablet (`810px`) + mobile (`390px`) стилі за один виклик JSX-фрагмента |
| **Фаза 2** | **Мульти-в'юпортні `observe.audit`, `observe.screenshot`, `audit_design` і `batch.ts`** | P0 | Аудит і скріншоти за замовчуванням бачать `desktop`, `tablet`, `mobile`; поломки на `390px` ловляться автоматично |
| **Фаза 3** | **Lumos-дизайн-система для нових проєктів + батч-редагування на старті** | P0 | Кожен новий проєкт стартує з повною 3-рівневою дизайн-системою (кольори, типографіка, простір, радіуси, тіні), яку агент може миттєво переналаштувати під бренд |
| **Фаза 4** | **Оновлення промптів, скілів і контексту редактора** | P1 | Агенти завжди використовують та адаптують готову дизайн-систему і верстають одразу під усі брейкпоінти |

---

## 3. Детальний план впровадження

### Фаза 1. Підтримка `responsive` прямо в JSX-фрагментах (`fragments.insert` / `fragments.replace`)

**Ціль:** дозволити агенту писати адаптивні оверрайди прямо в JSX без другого проходу `viewports.setOverride`.

#### 1.1. Синтаксис у JSX-фрагменті
Підтримати на будь-якому JSX-тезі атрибут `responsive` у природному React-об'єктному форматі:

```tsx
<section
  style={{ display: 'flex', flexDirection: 'row', gap: 'var(--space-gutter)', padding: 'var(--space-section-medium)' }}
  responsive={{
    tablet: { padding: 'var(--space-section-medium-md)' },
    mobile: { flexDirection: 'column', gap: 'var(--space-4)', padding: 'var(--space-section-medium-sm)' },
  }}
>
```

Ключі всередині `responsive` підтримують:
- імена в'юпортів (`tablet`, `mobile`, `desktop` — case-insensitive),
- аліаси рівнів (`md` → `tablet`, `sm` → `mobile`),
- ширину в пікселях (`'810'`, `'390'`, `810`, `390`), які розв'язуються через `resolveBreakpointWidth` з `packages/automation-core/src/operations/styles.ts`.

#### 1.2. Зміни в парсері й проміжному дереві
* **`packages/automation-core/src/ingestion/tree.ts`**:
  - Додати в інтерфейс `IngestedNode` поле `responsive?: Record<string, Record<string, string | number>>`.
* **`packages/automation-core/src/ingestion/jsx.ts`**:
  - Винести розбір `ObjectExpression` (зараз вбудований у `style`) в окремий хелпер `extractStyleObject(expr)`.
  - У `convertBabelJSX` при виявленні атрибута `responsive` (`JSXExpressionContainer` → `ObjectExpression`):
    - зчитати вкладені об'єкти по кожному ключу брейкпоінту;
    - кожен словник стилів прогнати через `normalizeStyles(bpStyles, unitContext, reporter, `${id}.${bpKey}`)` (автоматично приберуться `transition*`, розгорнуться `inset` / `paddingInline` / `marginBlock`, числа-офсети стануть `'Npx'`, `'transparent'` → `'rgba(0, 0, 0, 0)'`);
    - зберегти результат у `nodeObj.responsive` і **не додавати** `responsive` у `props` (щоб він не потрапив як HTML-атрибут у JSX-вихід).
  - Також обробити випадок перенесення/збереження `responsive`, якщо `autoHealNodeAndSubtree` трансформує вузол (`div` → `p`, обгортки SVG, каскадування текстових стилів): прокидати або не губити `responsive` на вузлі.

#### 1.3. Застосування `@media` правил та `@canvas` конфігу при вставці
* **`packages/automation-core/src/operations/fragments.ts`**:
  - Під час рекурсивного обходу `ingestedNodes` (поруч з `responsiveRulesMap`) збирати мапу `nodeResponsiveOverrides: Map<string, Record<string, Record<string, string>>>`.
  - Після `addNodeInCode` для кожного запису викликати `resolveBreakpointWidth(bpKey, targetCode, snapshot)` і застосувати стилі через `updateContainerQueryStyle(targetCode, nodeId, width, normalizedStyles)` (`@/code/generation/generator-styles`).
  - Автоматично гарантувати наявність стандартних в'юпортів (`Desktop 1200`, `Tablet 810`, `Mobile 390`) у `/** @canvas { ... } */`, якщо на сторінці з'явилися responsive-правила або ще не додані `DEFAULT_VIEWPORTS` (логіка частково вже є в рядках 533–572 `fragments.ts`, варто перевірити, що вона також спрацьовує коректно при `fragments.replace`).
  - Опціонально в `ingestedToNodeDef` / `fragments.ts`: якщо в inline `style` використано адаптивний dimension-токен (напр. `var(--space-section-medium)` або `var(--space-4)`), і в `app/globals.css` існують його `-md` / `-sm` рівні, а в `responsive` для цієї властивості немає ручного оверрайда — автоматично підв'язувати план із `buildDimensionPresetApplyPlan` (`src/shared/dimension-presets.ts`). Тоді навіть без явного `responsive={{}}` падінги й гепи плавно зменшуватимуться на планшеті й мобільці!

---

### Фаза 2. Мульти-в'юпортні аудит і скріншоти за замовчуванням

**Ціль:** прибрати «сліпоту» до `810px` і `390px` в обох контурах — MCP v2 та вбудованому агенті.

#### 2.1. `observe.audit` (`packages/automation-core/src/operations/observe.ts`)
* Оновити `observeAuditInputSchema`:
  - `viewport` / `vpId` залишаються опціональними;
  - додати `viewports?: string[]` (опціональний список в'юпортів) і `allViewports?: boolean`.
* Змінити поведінку за замовчуванням, коли не передано ні `viewport`, ні `vpId`, ні `viewports`:
  - замість перевірки одного лише `'desktop'` зчитувати всі в'юпорти активної сторінки (`resolveProjectViewports(code, snapshot)` з fallback на `['desktop', 'tablet', 'mobile']`);
  - виконувати snapshot + `runDesignAudit` по кожному в'юпорту;
  - поля верхнього рівня (`clean`, `passed`, `totalFindings`, `errors`, `warnings`, `violations`, `findings`) формувати як агрегат по всіх перевірених в'юпортах, позначаючи порушення префіксом брейкпоінту (напр., `[mobile 390px] SECTION_DEPASSE_VIEWPORT: ...`);
  - додати масив `viewports: Array<{ viewport, viewportWidth, status, clean, totalFindings, violations, findings, stats }>` для точної діагностики по кожному брейкпоінту (зберігаючи зворотну сумісність, коли `viewport` передано явно).
* Додати окрему перевірку **Responsive Coverage Hint**:
  - якщо на `mobile` (`390px`) або `tablet` (`810px`) є `OVERFLOW`, `OVERLAP` або `SECTION_DEPASSE_VIEWPORT`, і при цьому вузол/його батько не мають жодного `@media` override, додавати в повідомлення підказку щодо `responsive={{ mobile: ... }}` / `viewports.setOverride`.

#### 2.2. `observe.screenshot` (`packages/automation-core/src/operations/observe.ts`)
* Коли `viewport` та `viewports` не вказані:
  - замість `[input.viewport ?? 'desktop']` (рядок 1916) знімати набір ключових брейкпоінтів сторінки — за замовчуванням усі налаштовані в'юпорти або `['desktop', 'mobile']` (а `viewports: ['all']` розгортати у всі брейкпоінти з `@canvas`).
  - Якщо викликач передав конкретний `viewport: 'desktop'`, поведінка залишається строго одиночною (для економії токенів при локальних правках).

#### 2.3. Вбудований агент (`src/ai/agent/tools/read.ts`, `screenshot.ts`, `batch.ts`)
* **`audit_design` (`src/ai/agent/tools/read.ts`)**:
  - При виклику без `viewport` перевіряти всі в'юпорти сторінки (по аналогії з `batch.ts`, який уже містить логіку мульти-в'юпортного аудиту), щоб агент одразу бачив проблеми `tablet` і `mobile`.
* **`get_screenshot` (`src/ai/agent/tools/screenshot.ts`)**:
  - Додати підтримку `viewport: 'all'` (розгортання у всі `viewportsConfigAtom` ids) і рекомендувати в описі тула захоплювати `['desktop', 'mobile']` після створення/редагування секцій.
* **`batch.ts` (`src/ai/agent/tools/batch.ts`)**:
  - Розширити умову в блоці мульти-в'юпортного аудиту (рядки 449–454): перевіряти всі брейкпоінти не тільки коли батч явно міняв `viewport` чи `@media`, а й після будь-якого структурного/лейаутного запису (`insert_fragment`, `add_node`, `insert_section`, зміна `width`, `gridTemplateColumns`, `flexDirection`, `padding`, `fontSize`).

---

### Фаза 3. Адаптація Lumos-дизайн-системи зі Stacki під Revyme + редагування на старті

**Ціль:** кожен новий проєкт у Revyme має стартувати не з порожньої заглушки, а з готової, адаптивної, професійної дизайн-системи (кольори, 10 рівнів типографіки, 8-крокова шкала відступів + секційні відступи, радіуси, тіні), сумісної з UI-панелями Revyme, Oracle та інструментами агента.

#### 3.1. Адаптація Lumos (`D:\Stacki\stacki\...\base.css`) під інваріанти Revyme
Ключове технічне обмеження Revyme:
- `dimensionPresetValueError` (`src/shared/dimension-presets.ts`) та Oracle (`SPACING_PX_KEYS` у `src/code/oracle/checks/style-object.ts`) вимагають **піксельних значень** (`px` або `var(--space-...)`) для spacing/margin/radius пресетів і підтримують **3-рівневі токени**: базовий (Desktop `1200px+`), `-md` (Tablet `810px`), `-sm` (Mobile `390px`).
- Типографіка у `packages/automation-core/src/operations/typography.ts` працює через `--typo-<name>-*` (`size`, `size-md`, `size-sm`, `line-height`, `spacing`, `weight`, `font`, `color`, `min-default`, `min-md`).

Тому Lumos-систему переносимо у `DEFAULT_TOKENS_CSS` (`src/code/project/project-fs.ts`) в **нативному форматі Revyme** (адаптованому під `preset-gen.ts`, `SpacingControl`, `TypographyTool` і `ThemeToggle`):

1. **Кольори (`--color-*` + `:root.dark`)**:
   - **Поверхні (тональна глибина без зайвих тіней):**
     `--color-surface: #ffffff`, `--color-surface-2: #f4f4f5`, `--color-surface-3: #e4e4e7`, `--color-surface-dark: #18181b`
   - **Текст та лінії:**
     `--color-text: #18181b`, `--color-text-muted: #52525b`, `--color-text-light: #71717a`, `--color-border: rgba(24, 24, 27, 0.14)`, `--color-border-strong: rgba(24, 24, 27, 0.28)`
   - **Бренд і семантика:**
     `--color-brand: #4f46e5`, `--color-brand-light: #6366f1`, `--color-brand-text: #ffffff`, `--color-accent: #4f46e5`, `--color-success: #16a34a`, `--color-error: #dc2626`
   - Повний дзеркальний набір у `:root.dark` (поверхні `#111114` / `#1c1c21` / `#27272e`, текст `#fafafa` / `#a1a1aa`, межі `rgba(250, 250, 250, 0.16)`).
   - *(Уникаємо чистого `#000000` / `#ffffff` для основного тексту й темних поверхонь, відповідно до Draft Guards.)*

2. **Типографічна шкала (`--typo-*` з адаптивними `-md` та `-sm` рівнями)**:
   Перенести шкалу Lumos (`display`, `h1`–`h6`, `text-large`, `body` / `text-main`, `text-small`) з чітким кроком для Desktop / Tablet (`-md`) / Mobile (`-sm`), `line-height` і `letter-spacing`:
   - `display`: `104px` / md `80px` / sm `56px`, `line-height: 1.0`, `spacing: -0.03em`, `weight: 600`
   - `h1`: `76px` / md `60px` / sm `44px`, `line-height: 1.05`, `spacing: -0.03em`, `weight: 600`
   - `h2`: `56px` / md `46px` / sm `36px`, `line-height: 1.08`, `spacing: -0.025em`, `weight: 600`
   - `h3`: `42px` / md `36px` / sm `30px`, `line-height: 1.12`, `spacing: -0.02em`, `weight: 600`
   - `h4`: `32px` / md `28px` / sm `24px`, `line-height: 1.2`, `spacing: -0.015em`, `weight: 600`
   - `h5`: `24px` / md `22px` / sm `20px`, `line-height: 1.25`, `weight: 600`
   - `h6`: `18px` / md `17px` / sm `16px`, `line-height: 1.3`, `weight: 600`
   - `text-large`: `20px` / md `19px` / sm `18px`, `line-height: 1.45`, `weight: 400`
   - `body` (основний): `17px` / md `16px` / sm `16px`, `line-height: 1.55`, `weight: 400`
   - `text-small`: `14px` / md `14px` / sm `13px`, `line-height: 1.5`, `weight: 400`
   - Для сумісності з `empty-project.test.ts`: зберегти `heading` (або оновити тест `src/code/project/empty-project.test.ts` разом із `project-fs.ts` — явно зафіксувати у фазі, який варіант приймається).

3. **Шкала відступів, секційних падінгів, радіусів і контейнерів (`--space-*`, `--margin-*`, `--radius-*`, `--shadow-*`)**:
   За зразком Lumos `base.css` (8 кроків + site-margin + gutter + 3 секційні ритми) у 3-рівневому Revyme-форматі (`base`, `-md`, `-sm` у `px`):
   - Кроків відступів: `--space-1` (`8px` / `7px` / `6px`), `--space-2` (`12px` / `11px` / `10px`), `--space-3` (`16px` / `15px` / `14px`), `--space-4` (`24px` / `22px` / `20px`), `--space-5` (`32px` / `30px` / `28px`), `--space-6` (`40px` / `36px` / `32px`), `--space-7` (`48px` / `42px` / `36px`), `--space-8` (`64px` / `52px` / `40px`).
   - Сітка та секції: `--space-gutter` (`32px` / `24px` / `16px`), `--space-site-margin` (`48px` / `32px` / `16px`), `--space-section-small` (`80px` / `64px` / `48px`), `--space-section-medium` (`112px` / `88px` / `64px`), `--space-section-large` (`160px` / `124px` / `88px`).
   - Радіуси й тіні: `--radius-small: 8px`, `--radius-main: 16px`, `--radius-pill: 9999px`, `--shadow-card`, `--shadow-elevated`.
   - Максимальна ширина контейнера (як у Lumos `--max-width-small` / `--max-width-main`): `--container-max-small: 1120px`, `--container-max-main: 1360px` (або `1440px`, з інтеграцією в `presets.ts` і `fragments.ts` замість захардкодженого `'1360px'` у рядку 215 `fragments.ts`).

#### 3.2. Покращення font-inheritance для швидкого оновлення шрифту всієї системи
Зараз кожен `--typo-*-font` токен тримає літерал `'Inter', sans-serif`, тож заміна шрифту на всьому сайті вимагає оновлення кожного пресета окремо.
- **Пропозиція**: ввести два базові токени шрифтів у `:root` (напр. `--typo-font-display: 'Inter', sans-serif;` і `--typo-font-body: 'Inter', sans-serif;`) або оновлювати всі `--typo-*-font` одним батчем:
  - Перевірити в `font-preload.ts`, `TypographyTool` і `fonts.transformNextFont`, як вони резолвлять `var(--typo-font-display)`. Якщо UI-інспектор очікує пряме ім'я шрифту, краще зробити **атомарний batch-метод**, який оновлює шрифт, палітру та шкалу одразу в усіх пресетах чисто й без зламу інспектора!

#### 3.3. Новий інструмент пакетного оновлення дизайн-системи (для першого кроку агента)
Щоб агент не робив 15–30 окремих викликів `tokens.set` / `typography.set` на початку роботи над проєктом:
* **Додати `tokens.batchSet`** у `packages/automation-core/src/operations/tokens.ts` (та вбудований `set_tokens_batch` або розширення `set_token` у `src/ai/agent/tools/tokens.ts`):
  - приймає масив `{ name, value, darkValue?, category? }` і виконує одне атомарне оновлення `app/globals.css`.
* **Додати `typography.batchUpdate` (або `designSystem.update`)**:
  - дозволяє за 1 виклик оновити `displayFont`, `bodyFont`, `color` / `darkColor` та масштаби для наявних пресетів (`display`, `h1`–`h6`, `text-large`, `body`, `text-small`) без видалення `-md`/`-sm` адаптивних рівнів.
* **Покращити `formatDesignTokens` у `src/ai/agent/editor-context.ts`**:
  - замість сирого списку перших `TOKENS_CAP = 40` токенів (які легко переповнюються при 100+ токенах типографіки та відступів!) групувати контекст у компактне зведення:
    - `Colors` (name + light/dark);
    - `Typography presets` (по 1 рядку на групу: `h1 (76px / md:60px / sm:44px, Inter 600)`);
    - `Spacing & Radius presets` (по 1 рядку на групу: `--space-section-medium (112px / md:88px / sm:64px)`).
  - Тоді вся готова дизайн-система поміститься в ~1.5 KB контексту, і агент одразу бачитиме, що потрібно переналаштувати під новий бренд, а не створювати з нуля.

#### 3.4. Підтримка `clamp()` / fluid-одиниць у CSS-токенах (опціональний етап P2)
Якщо після тестування 3-рівневих `px`-пресетів (`base` / `-md` / `-sm`) знадобиться плавний інтерпольований скейлінг між брейкпоінтами як у Lumos:
* Розширити `dimensionPresetValueError` (`src/shared/dimension-presets.ts`) та `SPACING_PX_KEYS` (`src/code/oracle/checks/style-object.ts`) дозволом на `var(--space-...)` навіть якщо значення токена є `clamp(...)` (при збереженні UI-редактибельності через парсинг `min`/`max` аргументів або fallback у `SpacingControl`).

---

### Фаза 4. Оновлення системних інструкцій, скілів і `meta.guide`

1. **`src/ai/instructions/shared-writer.ts`**:
   - Прибрати з `SHARED_WRITER_DIRECTIVE` пораду пропускати `viewports` і `tokens` при вставці секцій.
   - Оновити `DIALECT_CARD`: додати 1 рядок про обов'язковість `responsive={{ tablet, mobile }}` або `viewports.setOverride` для багатоколонкових рядів, сіток, фіксованих ширин і великих падінгів/заголовків.
2. **`.agents/skills/revyme-quick-ui/SKILL.md` і `revyme-mcp/SKILL.md`**:
   - Навіть на Fast-Path (`fragments.insert`) дозволити й вимагати `responsive={{ tablet: ..., mobile: ... }}` у самому фрагменті та використання вже існуючих токенів (`--color-*`, `--space-*`, `--typo-*`, `--radius-*`) без створення нових токенів.
3. **`.agents/skills/revyme-director/SKILL.md` і `revyme-design-system/SKILL.md`**:
   - Задокументувати workflow **"Inspect → Patch Existing Design System → Build"**: на старті нового проєкту спершу переглянути готову дизайн-систему і, якщо бриф вимагає іншої палітри, шрифтів чи ритму, одним батчем (`tokens.batchSet` / `typography.batchUpdate`) відредагувати наявні токени й пресети замість створення паралельних.
4. **`packages/automation-core/src/registry.ts` (`meta.guide`)**:
   - Оновити `TASK_SCOPES['quick-ui-insert']` і `TASK_SCOPES['full-page-pipeline']` відповідно до нових можливостей `fragments.insert` (`responsive` у JSX), мульти-в'юпортного `observe.audit`, та редагування стартової дизайн-системи.

---

## 4. Критерії приймання та план перевірки

Для кожної фази проганяються unit/integration тести та typecheck:

1. **Фаза 1**:
   - Юніт-тести `packages/automation-core/test/capabilities/T03-ingestion.test.ts` та `T07-layout.test.ts`: `fragments.insert` та `fragments.replace` з `responsive={{ tablet: {...}, mobile: {...} }}` коректно генерують `@media`-правила, не лишають атрибут `responsive` у JSX і гарантують `desktop`/`tablet`/`mobile` у `@canvas`.
   - Автоматичне підв'язування `-md`/`-sm` при використанні dimension-токенів (`--space-section-medium` тощо) генерує відповідні `@media` оверрайди.
2. **Фаза 2**:
   - Тести `observe.audit` і `observe.screenshot` без аргументу `viewport`: повертають результати по всіх налаштованих в'юпортах (`desktop`, `tablet`, `mobile`), зберігаючи зворотну сумісність при передачі конкретного `viewport`.
   - Тести `src/ai/agent/tools/batch.test.ts` і `read.ts` (`audit_design`): виявляють `SECTION_DEPASSE_VIEWPORT` / `OVERFLOW` на `390px` навіть після операції без параметра `viewport`.
3. **Фаза 3**:
   - Оновити і перевірити `src/code/project/empty-project.test.ts`: стартовий `app/globals.css` валідно парситься `parsePresetTokens`, `groupDimensionTokens`, `groupTypographyPresets`, а Oracle (`checkFile`) приймає вузли, що посилаються на нові токени.
   - Тести `tokens.batchSet` і `typography.batchUpdate` у `T08` (`packages/automation-core/test/capabilities/`) + перевірка `formatDesignTokens` у `src/ai/agent/editor-context.test.ts`.
4. **Загальна верифікація після кожної фази**:
   - `npx vitest run` (таргетовані набори + регресія)
   - `npx tsc --noEmit` (без нових помилок типізації).
