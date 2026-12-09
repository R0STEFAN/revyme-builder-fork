# Архітектура підтримки CSS-класів, Inline-стилів, Станів класів та AI Design Pipeline у Revyme

**Статус:** Архітектурна специфікація (проєкт рішення)  
**Контекст:** Порівняння локального AI-дизайн воркфлоу **Stacki** (`D:\Stacki\stacki`) та **Revyme** (`d:\revyme-fork\revyme-builder-fork`)  
**Ціль:** Підняти візуальну якість сайтів, які AI-агенти створюють у Revyme з нуля, до рівня чистого сучасного фронтенду (HTML/CSS/Tailwind/React), **зберігши та підсиливши 100% візуальне редагування** на полотні та в панелі стилів.

---

## 1. Діагноз: чому AI-агент зараз створює слабший дизайн у Revyme, ніж у Stacki

Проблема не в можливостях моделей, а в архітектурних обмеженнях поточного діалекту Revyme, які змушують модель писати «безпечні коробкові» макети замість виразної верстки:

| Підсистема | Поточний стан у Revyme (перевірено в коді) | Як це впливає на дизайн AI-агента |
|---|---|---|
| **Парсер JSX** | `src/code/parsing/parser.ts` (рядки `45`, `1126`, `1478`, `1647`, `4811`) та `src/code/parsing/project-parser.ts:1604` додають `className` і `transition` у `PARSED_SKIP_ATTRS` — вони невидимі для `CanvasNode` і не передаються на DOM канвасу. | Агент не може використовувати CSS-класи, Tailwind чи каскадний дизайн; усе доводиться дублювати в громіздких inline `style={{ ... }}`. |
| **Ін’єкція CSS на канвасі** | `src/canvas/canvas-theme.ts` (`extractCanvasGlobals`, рядки `87–117`) вирізає з `app/globals.css` **тільки** `:root`, `:root.dark`, `[data-theme]` і `@keyframes` (плюс `@import`/`@font-face`). Усі класові правила та `@media` з `globals.css` відкидаються. | Навіть якщо агент напише `.hero-card:hover img` чи `@media` у `globals.css`, на канвасі редактора ці стилі повністю зникають. |
| **Hover / Descendant CSS** | `src/canvas/Renderer.ts:1178` робить просту заміну `/:hover\s*\{/g` → `[data-hover-preview]{`. Це працює лише для `:hover` у кінці селектора, але не для вкладених селекторів (`.card:hover .card-img`). | Для банального збільшення фото при наведенні на картку агент мусить робити `components.extract` + `variants.create` + `connections.create`. |
| **Зрізання `transition*`** | `packages/automation-core/src/ingestion/styles.ts:193` видаляє `transition*` на inline-стилях (`!options?.preserveTransitions`), хоча `Renderer.ts:1092` **і так** вимикає анімації під час редагування (`[data-content-root] * { animation: none !important; transition: none !important; }`). | Плавні CSS-мікровзаємодії зрізаються під час `fragments.insert` без реальної технічної потреби. |
| **Oracle-правила** | `src/code/oracle/check-file.ts:880–887` видає `CLASSNAME_STYLING`; `src/code/oracle/checks/style-object.ts:12–16` маркує `CSS_TRANSITION` і `CSS_ANIMATION`. | Діалект активно відштовхує модель від стандартних CSS-практик. |
| **Панель стилів (`StylesTool`)** | `src/editor/tools/StylesTool/index.tsx` і `src/editor/controls/ControlProvider.tsx` редагують лише inline `style={{...}}` (або `@media [data-id="..."]`). Псевдо-стани (`:hover`, `::before`) заховані в окремому попапі `PseudoElementControl.tsx` і жорстко прив’язані до `[data-id="..."]` через `generator-styles.ts:1581–1624` (`!important` на кожній властивості). | Неможливо візуально перемикатися між класом (`.card`), його станами (`.card:hover`, `.card::before`) та локальним `Inline`-перекриттям на одній панелі, як у Stacki (`SelectorPicker.tsx` / `ClassPicker.tsx`). |
| **Візуальний фідбек агента** | `packages/cli/src/mcp.ts` (`captureHeadlessScreenshot`) знімає 1 суцільний `fullPage` скріншот (`1200×6230px` або `390×11138px`), тоді як Stacki (`docs/design-mode/REMOVE.md`) нарізає сторінку до 6 окремих екранних зрізів. | Модель на високому стиснутому PNG погано розрізняє дрібну типографіку, лінії, контраст і баланс повітря по секціях. |
| **Обмеження Code Components** | `revyme-code-components/SKILL.md:8` обмежує Code Components лише WebGL/3D/калькуляторами; `controls-parser.ts:89–95` вимагає фіксовані px `@defaultWidth/@defaultHeight`; `code-component-runtime.ts:190–213` підміняє `useTranslations` заглушкою, що повертає сирий ключ і фіксовану локаль `'en'`; `CodeComponentHost.tsx:60` відкидає `className`; немає інлайн-редагування тексту всередині компонента. | Агент не може вільно створювати багаті інтерактивні React/Motion-секції (editorial-галереї, скрол-сторітелінг, таби, фільтри, паралакс) як повноцінні редаговані блоки. |

---

## 2. Загальна архітектурна схема (5 стовпів)

Система розширює базовий цикл Revyme (`ProjectFS → Parse → CanvasNode + CssRules → Renderer → ControlProvider/StylesTool → MutationQueue → Generators → ProjectFS`) без ламання існуючих інваріантів (`AGENTS.md`):

```mermaid
flowchart TD
    FS["ProjectFS (page.client.tsx + app/globals.css)"] --> P1["JSX Parser (CanvasNode + className)"]
    FS --> P2["CSS Rules Parser (cssRulesAtom + byte ranges)"]
    P1 --> R["Canvas Renderer (iframe + @scope [data-content-root])"]
    P2 --> R
    P1 --> CP["ControlProvider (styleTargetAtom: Inline / Class / State)"]
    P2 --> CP
    CP --> SB["StylesTool + SelectorBar (Inline | Classes | States)"]
    SB -->|"60fps live scrub"| BR["Canvas Bridge (patchStyles / setCanvasClassesCSS / live-selector)"]
    SB -->|"commit edit"| MQ["Mutation Queue (updateStyles / setNodeClasses / updateClassRule)"]
    MQ --> GEN["Generators (generator-styles.ts + class-style-gen.ts)"]
    GEN --> FS
    AI["AI Agent / MCP v2 (classes.* / cssRules.* / fragments.insert)"] --> GEN
    R -->|"viewport slices"| SCR["observe.screenshot (slices: true)"]
    SCR --> AI
```

---

## 3. Стовп A: Класи, Inline-стилі та Стани класів на панелі стилів (детальний дизайн)

Це центральна зміна у візуальному редакторі. Вона будується за тією ж ментальною моделлю, що й `StylePanel` у Stacki (`SelectorPicker` + `InlineStyleChip` + `State tabs` + `InheritedPropertyLabel`), але нативно інтегрована в архітектуру `ControlProvider` + `ToolAtoms` Revyme.

### 3.1. CSS-каскад та матриця пріоритетів (без війн `!important` і без конфлікту з unlayered reset)

**Критичне уточнення з аудиту коду:** у `public/preview.html:7`, `src/canvas-sandbox/index.html:37`, `src/preview/ServerPreview.tsx:226` та стартовому `app/globals.css` вже є **unlayered** ресет `*, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }`. За специфікацією CSS Cascade Layers будь-який unlayered стиль **завжди перемагає `@layer`**, тому загортання класів у `@layer revyme-classes` обнулило б `padding` і `margin` у всіх класах!

Рішення — **стандартні unlayered CSS-правила для класів без `!important`**, де специфічність працює природно:

| Рівень (від нижчого до вищого) | Де зберігається | Приклад селектора / атрибута | Специфічність / `!important` | Призначення |
|---|---|---|---|---|
| **1. Base / Resets / Tokens** | `app/globals.css` | `*, *::before, *::after`, `:root`, `:root.dark` | `(0,0,0)` / Ні | Ресети, змінні дизайну, шрифти, тема |
| **2. Базові класи** | `app/globals.css` або `<style>` | `.hero-card { padding: 32px; }` | `(0,1,0)` / **Ні** | Перевикористовувані стилі (чисто перемагають `* { padding: 0 }`) |
| **3. Комбо-класи** | `app/globals.css` / `<style>` | `.hero-card.featured { ... }` | `(0,2,0)` / **Ні** | Варіант-модифікатор класу |
| **4. Адаптив класу** | `@media (max-width: 810px)` | `@media (max-width: 810px) { .hero-card { padding: 20px; } }` | `(0,1,0)` / **Ні** | Мобільна/планшетна поведінка всіх елементів класу (на канвасі → `@container`) |
| **5. Стани класу та descendant hover** | `app/globals.css` / `<style>` | `.hero-card:hover { ... }`, `.hero-card:hover .card-img { ... }`, `.hero-card::before { ... }` | `(0,2,0)`+ / **Ні** | Інтерактивні стани та групові hover-ефекти |
| **6. Inline-стиль вузла** | JSX `style={{ ... }}` на `[data-id="..."]` | `<div data-id="card-1" style={{ padding: '40px' }}>` | `(1,0,0,0)` (inline) | Точкове перекриття конкретного елемента поверх його класів |
| **7. Вузлові стани, `[lang]` та адаптив вузла** | `<style>` сторінки | `[data-id="card-1"]:hover { ... }`, `@media (max-width: 810px) { [data-id="card-1"] { ... !important } }` | Так (як зараз) | Точковий `:hover`, локальний `[lang="en"]` чи мобільний override поверх inline |

**Чому ця матриця критична:**
- Класи **не мають `!important`**, тому будь-який drag/resize на полотні або зміна в режимі `Inline` миттєво перекриває стиль класу.
- Очищення властивості (`""`, Інваріант #3 Revyme) у режимі `Inline` повертає елемент до стилю класу.
- Якщо властивість не перебита інлайном, `.hero-card:hover` у `@layer revyme-states` природно перемагає `.hero-card` без `!important`.

---

### 3.2. Шар 1: Парсинг `className` та CSS-правил

#### A. Розширення `CanvasNode` (`src/code/parsing/parser.ts`)
1. Прибрати `'className'` і `'transition'` із `PARSED_SKIP_ATTRS` (рядок `45`) та із `skipAttrs` у `extractPropBindings` (`4811`) і `src/code/parsing/project-parser.ts:1604`.
2. Додати в `interface CanvasNode` (рядок `137`):
   ```ts
   /** Статичний рядок класів із `className="card glass"` */
   className?: string;
   /** Токенізований список класів у порядку появи */
   classList?: string[];
   /** Сирий вираз для динамічного `className={clsx(...)}` (read-only opaque, не ламається при редагуванні сусідніх пропсів) */
   classNameExpression?: string;
   ```
3. У трьох JSX-волкерах `parser.ts` (рядки `1126`, `1478`, `1647`) зчитувати атрибут `className`:
   - `StringLiteral` → `node.className = val.trim()`, `node.classList = val.trim().split(/\s+/).filter(Boolean)`.
   - `JSXExpressionContainer`: якщо це `StringLiteral` або статичний `TemplateLiteral` без виразів → так само; інакше зберегти raw source у `node.classNameExpression`, щоб редактор не знищував динамічні класи.
4. Перевірити `src/code/generation/generator-crud.ts`: `updateNodeInCode` (fast-path та Babel-path) не повинен чіпати `className`, а `AddNodeDef` (рядок `3389`) уже серіалізує `attrs` через `serializeJSXAttr`, що підтримає `className` нативно.

#### B. Новий модуль `src/code/parsing/css-rules-parser.ts` + стор `src/code/stores/css-rules-store.ts`
Зараз `src/code/parsing/pseudo-parser.ts` парсить лише `[data-id="..."]` правила регулярним виразом. Для класів, комбо-класів, вкладених селекторів і `@media` потрібен структурний парсер (на базі PostCSS або легкого балансованого CSS-токенайзера з точними позиціями символів `start`/`end`):

```ts
export interface CssRuleEntry {
  /** Унікальний ключ правила: `${filePath}::${mediaMaxWidth ?? 'base'}::${normalizedSelector}` */
  key: string;
  filePath: string;                 // 'app/globals.css' або активний 'app/page.client.tsx'
  source: 'globals' | 'page-style';
  selector: string;                 // '.hero-card', '.hero-card.featured', '.hero-card:hover', '.hero-card:hover .card-img'
  baseClasses: string[];            // ['hero-card'] або ['hero-card', 'featured']
  pseudo?: PseudoKind;              // 'hover' | 'active' | 'focus-visible' | 'before' | 'after' | ...
  descendant?: string;              // '.card-img' або '> img' (для parent-hover)
  mediaMaxWidth?: number;           // undefined = Desktop/Base, 810 = Tablet, 390 = Mobile
  styles: Record<string, string>;   // camelCase ключі, як у CanvasNode.styles
  range: { start: number; end: number }; // точні байти/офсети у вихідному CSS для точкового splice
}
```

**Нові Jotai-атоми (`src/code/stores/css-rules-store.ts`):**
- `globalsCssCodeAtom`: реактивне читання `projectFS.readFile('app/globals.css')` (прив’язане до `projectVersionAtom`, який уже бампається в `mutation-queue.ts:910`).
- `cssRulesIndexAtom`: об’єднаний індекс усіх `CssRuleEntry` із `app/globals.css` та `<style>` активного файлу (`extractStyleCSS(stableCodeAtom)`).
- `projectClassNamesAtom`: відсортований список усіх унікальних імен класів проєкту (для автодоповнення в `SelectorBar`).
- `getMatchedClassRules(classList, vpWidth)`: хелпер, який повертає всі правила (базові, комбо, адаптивні, стани), що застосовуються до елемента.

---

### 3.3. Шар 2: Канвас-рендерер, `@scope` і 60fps Live Preview

#### A. Безпечний скоупінг CSS у `src/canvas/canvas-theme.ts`
Розширити `extractCanvasGlobals(rawCSS, mode)`:
- Повертати `{ tokensCSS, fontsCSS, classesCSS }`.
- `tokensCSS`: `:root`, `:root.dark`, `[data-theme]`, `@keyframes` (як зараз).
- `fontsCSS`: `@import`, `@font-face` (у стабільному `[data-canvas-fonts]`, без FOUT).
- `classesCSS`: усі класові, комбо-класові, псевдо- та `@media`-правила з `app/globals.css` (відфільтровуючи небезпечні глобальні ресети `* { ... }` / `html` / `body`, або переписуючи `body`/`html` на `[data-content-root]`), загорнуті у:
  ```css
  @scope ([data-content-root]) {
    /* усі класи, стани, @container-трансформовані @media */
  }
  ```
  *(Fallback для середовищ без `@scope`: префіксація кожного селектора через `[data-content-root] `.)*

#### B. Оновлення `src/canvas/Renderer.ts`
1. **Застосування `className` на DOM елемента (`patchElement`, біля рядка `2906`):**
   - Синхронізувати `node.className` із `el.setAttribute('class', node.className)` (або `el.removeAttribute('class')`, якщо `node.className` порожній). Обережно: не затирати внутрішні службові класи канвасу, якщо такі використовуються — тримати службові прапорці на `data-*` атрибутах (що Revyme вже робить).
2. **Трансформація `@media → @container` і `vw/vh` для класів (біля рядка `1177`):**
   - Проганяти `classesCSS` через ті ж `mediaToCanvasContainer(classesCSS, drawnLadder)` та `resolveContainerQueryUnits(..., unitWidths)`, що й `pageCSSClean`.
   - Тоді `.hero-grid` із `@media (max-width: 810px)` автоматично перебудовується на планшетному й мобільному артбордах поруч із десктопним!
3. **Коректна трансформація `:hover` включно з descendant-селекторами (рядок `1178`):**
   - Замінити вузький regex `/:hover\s*\{/g` на селектор-aware переписування:
     - `.card:hover { ... }` → `.card[data-hover-preview] { ... }`
     - `.card:hover .card-img { ... }` → `.card[data-hover-preview] .card-img { ... }`
     - `.card:hover > svg { ... }` → `.card[data-hover-preview] > svg { ... }`
   - Так само для `:active` → `[data-active-preview]`, `:focus-visible` → `[data-focus-visible-preview]` під час редагування відповідного стану в `SelectorBar`.
4. **Окремий блок `/* canvas-classes-start */ ... /* canvas-classes-end */` + 60fps RPC:**
   - За аналогією з `refreshCanvasTokensImmediate()` у `src/canvas/node-ops.ts:451–519`:
     - додати в `canvas-sandbox` RPC метод `setCanvasClassesCSS(css: string)` (заміна блоку між маркерами без перемальовування React/DOM);
     - додати `<style data-canvas-live-selector>` (не перезаписується при `renderNodes`) для 60fps скрабінгу слайдерів під час редагування класу чи його стану.
5. **Інтерактивний режим прев’ю на канвасі (`Interactive Hover Preview`):**
   - Правило `[data-content-root] * { animation: none !important; transition: none !important; }` (`Renderer.ts:1092`) залишається активним у режимі редагування (щоб не гальмувати drag/resize), але отримує виняток `:not([data-state-preview-active])` — тоді під час натиснутого перемикача «Preview state» у `SelectorBar` користувач бачить реальну плавність CSS `transition` прямо на полотні.

---

### 3.4. Шар 3: Генератор CSS-правил та нові мутації

#### A. Новий генератор `src/code/generation/class-style-gen.ts`
Чисті функції `(code, ...args) => code` (відповідно до `AGENTS.md`), що виконують **точковий splice по byte-range** без переформатування всього файлу:
- `setNodeClassNameInCode(code: string, nodeId: string, className: string): string`
  - Знаходить елемент за `data-id` (`findFirstElementByDataId`), оновлює/додає `className="..."` або видаляє атрибут, якщо рядок порожній.
- `updateClassRuleInCode(css: string, selector: string, styles: Record<string, string>, options?: { mediaMaxWidth?: number; layer?: string }): string`
  - Оновлює існуючі декларації, додає нові, видаляє ключі зі значенням `''` (Інваріант #3).
  - Якщо всі декларації правила видалені — чисто прибирає порожній блок правила (або залишає порожній `.new-class {}`, якщо передано `keepEmpty: true` при створенні нового класу).
  - Не додає `!important` до правил класів (на відміну від `[data-id]` overrides).
  - Підтримує як чистий `app/globals.css`, так і `<style>{`...`}</style>` усередині `page.client.tsx`.
- `removeClassRuleInCode(css: string, selector: string, mediaMaxWidth?: number): string`
- `renameClassInProject(files: Map<string, string>, oldName: string, newName: string): FileChange[]`

#### B. Розширення `Mutation` у `src/code/mutation/mutation-queue.ts`
Додати в union `Mutation` (рядок `251`):
```ts
| { type: 'setNodeClasses'; nodeId: string; className: string }
| { type: 'updateClassRule'; filePath: string; selector: string; styles: Record<string, string>; vpWidth?: number; keepEmpty?: boolean }
| { type: 'removeClassRule'; filePath: string; selector: string; vpWidth?: number }
```
- Додати `'updateClassRule'` та `'removeClassRule'` (коли `filePath === 'app/globals.css'`) у `GLOBALS_CSS_VALUE_TYPES` / `GLOBALS_CSS_ADD_REMOVE_TYPES` (`mutation-queue.ts:906–907`) з викликом `refreshCanvasClasses()`.
- Коалесинг у `processQueue`: послідовні `updateClassRule` для одного `(filePath, selector, vpWidth)` зливаються в один запис.

---

### 3.5. Шар 4: Роутинг таргетів у `ControlProvider` та походження стилів (Provenance)

#### A. Новий стор `src/code/stores/style-target-store.ts`
```ts
export type StyleTarget =
  | {
      kind: 'inline';
      pseudo?: PseudoKind;          // undefined = style={{...}}, 'hover' = [data-id="..."]:hover
    }
  | {
      kind: 'class';
      classes: string[];            // ['hero-card'] або ['hero-card', 'featured']
      pseudo?: PseudoKind;          // 'hover' | 'active' | 'focus-visible' | 'before' | 'after' | ...
      descendant?: string;          // опціонально: '.card-img' або '> img'
      filePath: string;             // 'app/globals.css' або активний файл сторінки
    };

export const styleTargetAtom = atom<StyleTarget>({ kind: 'inline' });
export const styleStatePreviewAtom = atom<boolean>(true); // чи підсвічувати :hover/:active на полотні при виборі стану
```

**Правила життєвого циклу `styleTargetAtom` при зміні виділеного елемента (`selectedNodeId`):**
1. Стан `pseudo` завжди скидається на `undefined` (щоб не почати випадково редагувати `:hover` іншого блоку).
2. Якщо вибраний раніше клас присутній і на новому елементі — фокус залишається на цьому класі (зручно перемикатись між сусідніми картками).
3. Інакше застосовується преференс користувача (за замовчуванням: **`inline`**, якщо елемент без класів, або **перший власний клас** / **`inline`** — за вибором у налаштуванні `defaultStyleTarget`).

#### B. Прозорий роутинг у `src/editor/controls/ControlProvider.tsx`
Усі 25+ контролерів (`StylesTool`, `LayoutTool`, `SizeTool`, `TextStyleTool`) уже читають контекст `useControl()`. Розширюємо `ControlContextValue`:

```ts
export type PropertyProvenance =
  | { source: 'target' }                           // задано прямо в активному таргеті (синій індикатор)
  | { source: 'inline-override' }                  // перекрито inline-стилем, коли вибрано клас (помаранчеве попередження)
  | { source: 'class'; selector: string; filePath: string } // прийшло з класу, коли вибрано Inline (сіро-блакитний індикатор)
  | { source: 'inherited'; fromSelector?: string } // успадковано від батька / computed
  | { source: 'unset' };
```

**Як працюють методи `ControlProvider` залежно від `styleTarget`:**

| Метод | `kind: 'inline'` (без `pseudo`) | `kind: 'inline'` + `pseudo` | `kind: 'class'` (з/без `pseudo` і `vpWidth`) |
|---|---|---|---|
| **Read (`styles`)** | Як зараз (`node.styles` + replica `@media` + variant). Для відсутніх ключів `provenance` показує matched class rule або `findNodeComputedStyleAsync`. | `pseudoStylesAtom.get(node.id)?.[pseudo]` | Правило з `cssRulesIndexAtom` для `(selector, vpWidth)` із каскадним fallback від Desktop → поточний `vpWidth` та від базового стану → `:hover`. |
| **Live scrub (`updateStyleLive`)** | `bridge.patchStyles(id, prefix, styles)` (як зараз) | `injectCanvasCSS([data-id="x"][data-hover-preview], ...)` | Оновлює `<style data-canvas-live-selector>` через `bridge.injectCSS` для `[data-content-root] .card...` (усі картки класу оновлюються в реальному часі на 60fps!). |
| **Commit (`updateStyle` / `updateMultipleStyles`)** | `updateNodeStyles(...)` (як зараз) | `queueMutation({ type: 'updatePseudoStyle', nodeId, pseudo, styles })` | `queueMutation({ type: 'updateClassRule', filePath, selector, vpWidth, styles })` |
| **Reset (`updateStyle(key, '')`)** | Видаляє з `style={{}}` (або `@media [data-id]`) → повертається до класу | Видаляє ключ із `[data-id]:pseudo` | Видаляє ключ із CSS-правила класу |

**Бонус у `ControlLabel.tsx` (аналог `InheritedPropertyLabel.tsx` зі Stacki):**
- Клік по індикатору походження (наприклад, *«Із класу `.hero-card`»* або *«Перекрито в `Inline`»*) показує міні-поповер із кнопкою **«Перейти до `.hero-card`»** (перемикає `styleTargetAtom` в один клік) або **«Скинути локальне перекриття»**.

---

### 3.6. Шар 5: UI компоненти на панелі стилів (`SelectorBar` + `StateStrip` + `TransitionControl`)

Новий блок `src/editor/tools/StylesTool/SelectorBar.tsx` розміщується у верхній частині панелі інспектора (над секціями `Layout` / `Size` / `Typography` / `Styles`, або як закріплена шапка `StylesTool`, щоб завжди бути перед очима при скролі):

```text
┌────────────────────────────────────────────────────────────────┐
│ Selector                                    [globals.css ▾] 👁 │
│ ┌──────────┐ ┌──────────────┐ ┌─────────┐                      │
│ │ ● Inline │ │ .hero-card × │ │ .glass ×│ + Add class...       │
│ └──────────┘ └──────────────┘ └─────────┘                      │
│ ↳ Sub-selector: [ none ▾ ]  (напр. > img, .card-title)         │
├────────────────────────────────────────────────────────────────┤
│ State:  [ Default ] [ :hover ● ] [ :active ] [ :focus ] [ + ]  │
└────────────────────────────────────────────────────────────────┘
```

#### Деталі UX `SelectorBar`:
1. **Пігулка `Inline` (завжди перша):**
   - Виділяється теплим бурштиновим акцентом (як `InlineStyleChip` у Stacki), щоб користувач **ніколи не плутав**, чи редагує він один конкретний елемент (`style={{}}`), чи спільний клас (`.hero-card`).
   - Показує індикатор-крапку, якщо на вузлі вже є локальні inline-стилі.
2. **Пігулки класів елемента:**
   - **Звичайний клік** — вибирає цей клас як активний таргет (синій/брендовий акцент). Уся панель стилів нижче показує властивості саме цього класу.
   - **`Shift` / `Alt` + клік** — комбінує класи в комбо-селектор (`.hero-card.glass`), зберігаючи порядок появи в `classList` (як у `ClassPicker.tsx` Stacki).
   - **`×` на пігулці** — знімає клас із `className` цього вузла (сам CSS-клас у файлі не видаляється).
   - **Бейдж кількості вузлів** (підказка при наведенні): *«Впливає на 6 елементів на сторінці»* — миттєва прозорість глобальних змін.
   - **Розрізнення Tailwind / Utility класів** (якщо підключено Tailwind): утилітарні класи (`p-6`, `rounded-xl`) відображаються приглушеною пігулкою з можливістю швидко видалити або перебити в `Inline`, не засмічуючи список редагованих кастомних класів.
3. **Поле `+ Add class`:**
   - Fuzzy-автодоповнення по `projectClassNamesAtom` + створення нового класу по `Enter` (валідація CSS-ідентифікатора, автоматичне додавання в `className` вузла та створення правила в обраному файлі).
4. **Перемикач станів (`StateStrip`):**
   - Таби: **`Default`**, **`:hover`**, **`:active`**, **`:focus-visible`**, **`::before`**, **`::after`**, плюс меню `+` для `:focus`, `:focus-within`, `:disabled`, `:checked`, `::placeholder` і custom-суфікса (`:nth-child(...)`, `[data-open="true"]`).
   - Крапка на табі показує, що для активного таргета (класу чи `Inline`) у цьому стані вже є стилі.
   - При перемиканні на `:hover` / `:active` / `:focus-visible` канвас автоматично виставляє `data-hover-preview` (тогл-іконка ока `👁` дозволяє вмикати/вимикати прев’ю стану).
5. **Опціональний Sub-selector (`> img`, `.card-title`) для Parent-Hover:**
   - Показується як компактний випадаючий рядок, коли вибрано клас + стан (наприклад, `.hero-card` + `:hover`) і всередині вузла є дочірні елементи з класами чи тегами (`img`, `svg`, `h3`).
   - Один клік дозволяє візуально налаштувати **`.hero-card:hover img { transform: scale(1.05); }`** без жодного написання CSS вручну і без створення Design Component!
6. **Новий `TransitionControl.tsx` у `StylesTool/atoms/`:**
   - Повноцінний рядок у `StylesTool` (property: `all` / `transform` / `opacity` / `background-color` / `color` / `border-color` / `box-shadow`, duration у `ms`/`s`, easing-пресети включно з editorial cubic-bezier, delay).
   - Перевикористовує вже наявні `parseTransitionShorthand` / `formatTransitionShorthand` / `CSS_EASING_OPTIONS` з `src/shared/animation-utils.ts` (які зараз використовуються лише всередині `PseudoElementControl.tsx:27–29`).
7. **Уніфікація з `PseudoElementControl.tsx`:**
   - `PseudoElementControl.tsx` залишається як backward-compatible fallback для кастомних/рідкісних псевдо-селекторів або поступово замінюється єдиним `StateStrip`, адже тепер *усі* контролери панелі (`Fill`, `Padding`, `Typography`, `Shadow`, `Transform`, `Filter`, `Transition`) працюють у будь-якому стані нативно.

---

## 4. Стовп B: Зняття обмежень Інжестора, Oracle та нові операції MCP v2

Щоб AI-агент (і людина через код/MCP) могли на повну користуватися новою моделлю стилів:

### 4.1. Інжестор (`packages/automation-core/src/ingestion/`)
1. **`styles.ts` (рядок `193`):** змінити поведінку за замовчуванням на `preserveTransitions: true` (припинити вирізати `transition*` на inline-стилях і в `fragments.insert`).
2. **`jsx.ts` (`autoHealNodeAndSubtree`):**
   - Пропускати й зберігати `className` у `props` вузла при `fragments.insert` / `fragments.replace`.
   - **Важливий захист макета:** якщо вузол має `className` і відповідний клас у `app/globals.css` / `<style>` уже задає `display`, `grid-template-columns` або `flex`, AST Auto-Healer **не повинен** примусово дописувати inline `display: 'flex', flexDirection: 'column', flex: '0 0 auto'` (бо inline переб’є CSS Grid чи flex-розкладку класу!).

### 4.2. Oracle (`src/code/oracle/`)
1. **`check-file.ts:880–887`:** прибрати `CLASSNAME_STYLING` як помилку/варнінг (або залишити лише діагностику, якщо `className` посилається на неіснуючий клас поза Tailwind/CSS).
2. **`checks/style-object.ts:12–16`:** прибрати `CSS_TRANSITION` і `CSS_ANIMATION` із блокуючих/діалектних зауважень.
3. Зберегти жорстке блокування `validatePlan` виключно для **Tier 3** (синтаксис, неіснуючі імпорти, дублікати `data-id`, порожній `RESOLVE_EMPTY`, зламані форми/медіа).

### 4.3. Нові операції MCP v2 (`packages/automation-core/src/operations/`)
Додати 2 компактні групи інструментів (також доступні через `@revyme/cli`):
- **`classes.*`**:
  - `classes.set({ filePath?, nodeId, className })` — встановити/замінити `className` вузла.
  - `classes.add({ filePath?, nodeId, classes: string[] })` — додати класи без дублювання.
  - `classes.remove({ filePath?, nodeId, classes: string[] })` — зняти класи.
- **`cssRules.*`**:
  - `cssRules.list({ filePath? })` — повернути індекс усіх класів, станів, `@media` і `@keyframes` із `app/globals.css` і `<style>`.
  - `cssRules.set({ filePath?: 'app/globals.css' | string, selector, styles, breakpoint?, layer? })` — створити/оновити правило (напр. `.hero-card`, `.hero-card:hover`, `.hero-card:hover img`) за 1 виклик.
  - `cssRules.batchSet({ filePath?, rules: [...] })` — записати всю дизайн-систему класів (20–30 правил включно з `:hover`, `::before`, `@media`) **одним атомарним викликом** замість 20 послідовних `styles.set` / `variants.create`!
  - `cssRules.remove({ filePath?, selector, breakpoint? })` — видалити правило.
- Розширити `fragments.insert` / `fragments.replace` опціональним параметром `css?: string` — щоб агент міг в **1 єдиний виклик** вставити семантичний JSX із `className` + його CSS-правила (класи, `:hover`, `@keyframes`, `@media`).

---

## 5. Стовпи C, D, E: Підсилення якості AI-дизайну на рівні Stacki

Крім самої панелі стилів, для стрибка візуальної якості сайтів потрібні ще три взаємопов’язані покращення:

### 5.1. Стовп C: По-екранні скріншоти в `observe.screenshot` (`packages/cli/src/mcp.ts`)
- Додати в `captureHeadlessScreenshot` та схему `observe.screenshot` параметри:
  - `slices?: boolean` (або `mode: 'fullPage' | 'slices' | 'viewport'`)
  - `sliceHeight?: number` (дефолт `900` для desktop, `844` для mobile)
  - `maxSlices?: number` (дефолт `6`, як у Stacki `docs/design-mode/REMOVE.md`)
- Після scroll-walk (який активує `whileInView` та `RevymeSplitText`, уже реалізовано в `d08f4795`) Playwright знімає серію 1:1 фреймів (`slice-01.png` … `slice-06.png`) із невеликим перекриттям (`60px`), повертаючи масив шляхів.
- **Ефект:** Агент-критик бачить реальний розмір шрифтів, контраст тексту на фото, обрізання та повітря в кожній секції — без втрати роздільності на 10000px-полотні.

### 5.2. Стовп D: Свобода Code Components для AI-агента без втрати візуального редагування

У Revyme **вже існує потужний фундамент Code Components**:
- `src/code/components/controls-parser.ts` підтримує **13 типів візуальних контролів** (`slider`, `color`, `text`, `select`, `toggle`, `number`, `upload`, `slot`, `imageList`, `objectList`, `font`, `group`, `transition`);
- `src/canvas-sandbox/sandbox-code-host.ts` (`buildSlotChildren`) уже вміє передавати живі візуальні ноди канвасу в слоти Code Component;
- `src/canvas/code-component-runtime.ts` уже дає `withResponsiveProps`, `useStaticCanvas` і живий `useTheme` (реагує на перемикач тем редактора через `MutationObserver`).

Але зараз цей механізм штучно «затиснутий» як нішовий інструмент для WebGL/Three.js. Щоб агент міг проєктувати **складні, преміальні інтерактивні секції рівня Awwwards / Stacki**, а користувач усе одно редагував їх візуально, потрібні **6 конкретних змін**:

#### 1. Режим повноцінних дизайн-секцій: `fluid` / `auto` розміри (`controls-parser.ts`, `sandbox-code-host.ts`)
- Зараз `controls-parser.ts:89–95` приймає лише числа у px (`@defaultWidth 600`, `@defaultHeight 400`), а `sandbox-code-host.ts:101–107` вважає Code Component фіксованим прямокутником.
- **Зміна:** дозволити в анотаціях `/** @defaultWidth 100% */` (або `fill`) та `/** @defaultHeight auto */` (або `fit-content`), плюс `/** @section true */` (маркер секційного компонента, який при вставці на сторінку автоматично займає всю ширину контейнера і росте за висотою контенту без циклу `ResizeObserver`).

#### 2. Візуальне інлайн-редагування контенту прямо на канвасі (`data-prop` / Canvas Bound Text)
- Аналог Stacki `docs/canvas-bound-text.md`, адаптований під Revyme:
  - Усередині Code Component агент (або автогенератор) позначає редаговані тексти/зображення атрибутом **`data-prop="headline"`**, **`data-prop="subtitle"`** або шляхом до елемента масиву **`data-prop="items[0].title"`** (відповідно до полів у `/** @controls */`).
  - Подвійний клік користувача прямо по цьому заголовку на полотні (або клік по фото `data-prop-media="heroImage"`) не вимагає відкривати бічну панель — редактор відкриває **нативний інлайн-редактор тексту / Image Picker**, а при коміті оновлює відповідний проп екземпляра `<HeroShowcase headline="..." />` у `page.client.tsx` (або ключ у `messages/{locale}.json`, якщо проп прив’язаний до `t(...)`).
  - **Результат:** користувач редагує тексти й фото всередині складного React-компонента точно так само природно, як у звичайних `div`/`h1` канвасу.

#### 3. Реальні `next-intl`, локаль та CMS JSON усередині Code Components на канвасі (`code-component-runtime.ts`)
- Зараз у `src/canvas/code-component-runtime.ts:190–213`:
  - `stubUseTranslations` повертає сам ключ (`t('hero.title')` → `'hero.title'`), а `useLocale()` завжди повертає `'en'`.
- **Зміна:**
  - Прокинути в `code-component-runtime` (через `projectFS` / `bridge.setLocaleState`) активну локаль редактора (`activeLocale`) і словник `messages/{activeLocale}.json` (із fallback на дефолтну локаль) → `useTranslations()` і `useLocale()` почнуть показувати **справжні українські/англійські тексти прямо на канвасі** й миттєво реагувати на перемикач мов!
  - Підтримати у `MODULE_MAP` динамічний резолвер імпортів `@/cms/*.json` (читаючи актуальні дані з `projectFS` / `collectionDataAtom`) → інтерактивні галереї, фільтровані каталоги, каруселі портфоліо чи пошукові секції зможуть напряму споживати CMS-колекції з двомовним `localizeRows`!

#### 4. Розширений `MODULE_MAP`, локальні модулі та `className` на обгортці (`code-component-runtime.ts`, `CodeComponentHost.tsx`, `check-file.ts`)
- **Передача `className`:** у `src/canvas/CodeComponentHost.tsx:60` прибрати пропуск `className` (`if (key.startsWith('data-') || key === 'style' || key === 'className') continue;`), передаючи `className` у компонент (аналогічно `style`), щоб класи з `SelectorBar` працювали й на Code Components.
- **Свобода імпортів для агента:**
  - Додати в `MODULE_MAP` і `IMPORT_ALLOWLIST` (`check-file.ts:69–105`) базові пакети сучасного UI (зокрема **`lucide-react`**, **`clsx`**, за наявності в проєкті — утиліти з `@/lib/*` і локальні підкомпоненти `./*` у `components/`).
  - Дозволити Code Components підключати спільні CSS-класи з `app/globals.css` (які вже ін’єктуються під `@scope ([data-content-root])` у Стовпі A) і локальні `<style>` всередині компонента.
- **Підтримка Tailwind CSS на канвасі (опціонально):**
  - Якщо `app/globals.css` містить `@import "tailwindcss"`, dev-сервер / воркер компілює використані класи проєкту (як із `page.client.tsx`, так і з `components/*.tsx`) у віртуальний stylesheet під `@scope ([data-content-root])` через `setCanvasClassesCSS`.

#### 5. «Slot-First» композиція (Інтерактивний каркас у коді + візуальні діти на канвасі)
- Використовувати вже існуючий `type: "slot"` (`controls-parser.ts:61–63`, `buildSlotChildren` у `sandbox-code-host.ts:42`) як **основний патерн** для креативних секцій:
  - Складна механіка живе в Code Component (`StickyScrollShowcase`, `HorizontalGallery`, `ParallaxSplitHero`, `InteractiveTabs`, `MagneticCTA`).
  - Контент усередині (картки, кнопки, бейджі, форми) може бути як масивом у `objectList` / CMS, так і **вільними візуальними нодами в слотах**, які користувач рухає, стилізує через `SelectorBar` і редагує на канвасі.
- Додати в `codeComponents.create` автоматичний pre-flight і автогенерацію базової схеми `/** @controls */` із TypeScript `interface Props` (як у Stacki `propSchema.ts`), щоб агент не витрачав токени й не помилявся на ручному JSON усередині JSDoc!

#### 6. Чітка матриця вибору для агента (Коли Canvas JSX + CSS-класи, а коли Code Component)

| Тип блоку | Рекомендований механізм | Як редагує користувач у Revyme |
|---|---|---|
| Статичні й адаптивні секції, хедер, футер, текстові блоки, сітки карток із `:hover` / `.card:hover img` | **Canvas JSX (`page.client.tsx`) + CSS-класи (`globals.css`)** | Повне редагування кожного вузла на канвасі + `SelectorBar` (`Inline` / класи / стани) |
| Повторювані UI-примітиви з варіантами (`Button`, `PricingCard`, `Badge`) | **Design Component** (`components.extract` + `variants.create`) або **CSS-клас** | Варіанти + пропси + класи |
| Складні інтерактивні секції (фільтрована галерея з лайтбоксом, скрол-паралакс/sticky-сцена, кастомні таби/акордеони, WebGL/Canvas, калькулятори, інтерактивні слайдери) | **Hybrid Code Component** (`components/*.tsx` із `/** @controls */`, `data-prop`, слотами, CMS/i18n) | Інлайн-редагування текстів/фото (`data-prop`) + панель `ComponentPropsTool` (`objectList`, `color`, `slider`, `select`) + слоти + обгортка в `SelectorBar` |

---

### 5.3. Стовп E: Оновлення дизайн-скілів (`revyme-director`, `revyme-code-components` і `revyme-mcp`)
- Оновити `.agents/skills/revyme-director/SKILL.md`, `.agents/skills/revyme-code-components/SKILL.md`, `references/subagent-prompts.md` та `.agents/skills/revyme-mcp/SKILL.md`:
  - Зняти заборону на `className`, CSS-переходи, scoped CSS та `@keyframes` на полотні, додавши 1-кроковий потік `cssRules.batchSet` + `fragments.insert({ jsx, css })`.
  - Зняти штучне обмеження «Code Components тільки для 3D/калькуляторів» — дозволити **Hybrid Code Sections** із `data-prop`, `@defaultWidth 100%`, `@defaultHeight auto`, слотами та доступом до `next-intl` / `@/cms/*.json`.
  - Додати обов’язковий **Art-Direction Slice Audit** через `observe.screenshot({ slices: true })`: оцінка кожної секції окремо (ієрархія типографіки, асиметрія/ритм, контраст фото, відсутність «коробкових» повторів) із мінімум 1 ітерацією візуального шліфування.

---

## 6. Крайові випадки та інваріанти безпеки

1. **100% зворотна сумісність:** Проєкти без `className` і без класів у `globals.css` відкриваються та редагуються абсолютно ідентично поточній поведінці (у `SelectorBar` активна пігулка `Inline`, жодних зайвих мутацій у файлах).
2. **Ізоляція UI редактора:** Будь-який користувацький CSS (класи, тегові правила, Tailwind) потрапляє на полотно **тільки** під `@scope ([data-content-root])` і **ніколи** не може вплинути на тулбари, оверлеї виділення чи панелі редактора.
3. **Drag & Resize на канвасі для елементів із класами:**
   - Якщо `width`/`height` елемента задані класом (`.hero-card { width: 400px }`), початок ресайзу на полотні за замовчуванням пише в активний `styleTarget`:
     - при `target.kind === 'inline'` → пише `style={{ width: '...' }}` (перебиває клас лише для цього елемента);
     - при `target.kind === 'class'` → оновлює `width` у правилі класу (масштабує всі елементи класу на 60fps через `live-selector`, або пропонує опцію *«Resize always writes Inline»* для уникнення сюрпризів — рекомендується на старті: **drag/resize завжди пише в активний таргет із чіткою підказкою на канвасі**, або за замовчуванням в `Inline`, якщо не затиснуто модифікатор).
4. **Динамічний `className={clsx(...)}`:** Якщо на вузлі динамічний вираз, `SelectorBar` показує read-only бейдж `Dynamic classes` (не ламаючи JSX) і автоматично переводить редагування в `Inline`, або дозволяє читати фактичні `classList` із DOM канвасу для переходу до відповідних CSS-правил.
5. **Template / Layout (`layout::`) та Component Instances:**
   - Класи з `app/globals.css` глобальні, тому автоматично працюють і для `LayoutClient`, і для розгорнутих `Design Components` (на відміну від `[data-id]`, які потребували `layout::` і `instanceId:` префіксування).
   - У `expandComponent` потрібно зберегти `className` на розгорнутих вузлах.
6. **Undo / Redo та синхронізація `globals.css`:**
   - Операції `setNodeClasses` (у `page.client.tsx`) і `updateClassRule` (у `app/globals.css`) мають записуватись у стек історії як єдина транзакція (коли додається новий клас + створюється правило), щоб `Ctrl+Z` чисто відкочував обидва файли.

---

## 7. Поетапний план реалізації (Roadmap)

### Фаза 1 — Фундамент: Парсер, Канвас-скоупінг, `transition` та Oracle
- **Файли:**
  - `src/code/parsing/parser.ts`, `src/code/parsing/project-parser.ts` (збереження `className`, `classList`, `classNameExpression`).
  - `src/canvas/canvas-theme.ts` (виділення `classesCSS` із `@scope ([data-content-root])`).
  - `src/canvas/Renderer.ts`, `src/canvas/node-ops.ts`, `src/canvas-sandbox/` (`el.setAttribute('class', ...)`, `@media → @container` для `classesCSS`, descendant `:hover` → `[data-hover-preview]`, `setCanvasClassesCSS`).
  - `packages/automation-core/src/ingestion/styles.ts`, `jsx.ts` (збереження `transition*` і `className`, захист класового `display` від авто-переписування в `flex`).
  - `src/code/oracle/check-file.ts`, `checks/style-object.ts` (зняття `CLASSNAME_STYLING` / `CSS_TRANSITION`).
- **Перевірка:** `npx tsc --noEmit`, юніт-тести парсера, `Renderer.test.ts` (класи + `@media` на 3 в’юпортах + `.card:hover img`), тести Oracle та `ingestion`.

### Фаза 2 — CSS-парсер, генератор, мутації та `ControlProvider` Routing
- **Файли:**
  - `src/code/parsing/css-rules-parser.ts` + `src/code/stores/css-rules-store.ts`.
  - `src/code/generation/class-style-gen.ts` (точкові byte-range сплайси для `app/globals.css` і `<style>`).
  - `src/code/mutation/mutation-queue.ts` (`setNodeClasses`, `updateClassRule`, `removeClassRule`, live-refresh `globals.css`).
  - `src/code/stores/style-target-store.ts` + `src/editor/controls/ControlProvider.tsx` (маршрутизація `styles`, `updateStyle`, `updateStyleLive`, `provenance`).
- **Перевірка:** round-trip тести (`parse → updateClassRule → re-parse`, збереження коментарів і сусідніх правил, очищення через `""`), тести `ControlProvider` для `inline` vs `class` vs `class:hover` vs `tablet breakpoint`.

### Фаза 3 — UI панелі стилів (`SelectorBar`, `StateStrip`, `TransitionControl`, Provenance)
- **Файли:**
  - `src/editor/tools/StylesTool/SelectorBar.tsx` (пігулка `Inline`, пігулки класів, Shift-комбо, `+ Add class` із автодоповненням, sub-selector, перемикач станів `Default / :hover / :active / :focus-visible / ::before / ::after`, тогл live-прев’ю стану).
  - `src/editor/tools/StylesTool/atoms/TransitionControl.tsx`.
  - `src/editor/tools/StylesTool/index.tsx` + `src/editor/controls/ControlLabel.tsx` (індикатори походження значення та перехід у клас в один клік).
- **Перевірка:** компонентні тести `SelectorBar.test.tsx`, `ControlLabel.test.tsx`, ручна перевірка в браузері (60fps скрабінг класу, перекриття в `Inline`, скидання `""`, `:hover` і `.card:hover img` прев’ю).

### Фаза 4 — MCP v2, по-екранні скріншоти та оновлення `revyme-director`
- **Файли:**
  - `packages/automation-core/src/operations/classes.ts`, `css-rules.ts`, оновлення `fragments.ts` (`css?: string`).
  - `packages/cli/src/mcp.ts` (`observe.screenshot` із `slices: true`, `sliceHeight`, `maxSlices`).
  - `.agents/skills/revyme-director/SKILL.md`, `revyme-mcp/SKILL.md`.
- **Перевірка:** capability-тести в `packages/automation-core/test/`, `mcp-screenshot.test.ts`, перезбірка `@revyme/cli`, енд-ту-енд тест створення сайту з того самого промпту фотографа і візуальне порівняння.

### Фаза 5 — Свобода Code Components (Hybrid Code Sections) та Tailwind JIT
- **Файли:**
  - `src/code/components/controls-parser.ts`, `src/canvas-sandbox/sandbox-code-host.ts` (`@defaultWidth 100%`, `@defaultHeight auto`, `@section true`, автовивід базових `@controls` із `interface Props`).
  - `src/canvas/code-component-runtime.ts`, `src/canvas/CodeComponentHost.tsx`, `src/code/oracle/check-file.ts` (реальний `next-intl` + `@/cms/*.json` на канвасі, прокидання `className`, розширення `MODULE_MAP` / `IMPORT_ALLOWLIST`: `lucide-react`, `clsx`, локальні `./*` та `@/lib/*`).
  - `src/canvas-sandbox/` + `src/editor/` (інлайн-редагування `data-prop` тексту та `data-prop-media` зображень прямо на полотні всередині Code Components).
  - `.agents/skills/revyme-code-components/SKILL.md`, `revyme-director/SKILL.md` (документування матриці вибору: Canvas JSX + класи vs Hybrid Code Sections + слоти).
  - Опціональний Tailwind CSS JIT для проєктів із `@import "tailwindcss"` під `@scope ([data-content-root])`.
- **Перевірка:** тести `code-component-runtime.test.ts` (`useTranslations` / `useLocale` / `@/cms/*.json` на канвасі), `CodeComponentHost.test.ts` (`className` + `auto` height), e2e-тест подвійного кліку по `data-prop` усередині Code Component.
