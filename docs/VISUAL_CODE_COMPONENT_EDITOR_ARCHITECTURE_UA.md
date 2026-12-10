# Архітектура візуального редактора Code Components (Hybrid Live-React + AST Inspector) у Revyme

**Статус:** Архітектурна специфікація (проєкт рішення)  
**Дата:** 2026-12-10  
**Ціль:** Дозволити користувачу подвійним кліком заходити в будь-який AI- чи вручну написаний Code Component зі стандартною JSX-структурою та стилями (галереї з фільтрами, таби, картки, інтерактивні секції), візуально вибирати внутрішні елементи, правити їхні статичні стилі й CSS-класи на панелі стилів, бачити й редагувати CMS-біндінги та безпечно змінювати порядок/структуру елементів — **не чіпаючи JS-логіку компонента і не накладаючи жодних обмежень на свободу AI-агента**.

---

## 1. Головний принцип: Zero-Constraint Agent / Best-Effort Builder

Досвід побудови AI Design Pipeline у Revyme ([CSS_CLASSES_STYLES_PANEL_AND_AI_DESIGN_ARCHITECTURE_UA.md](CSS_CLASSES_STYLES_PANEL_AND_AI_DESIGN_ARCHITECTURE_UA.md)) показав критичну закономірність: будь-яка спроба нав’язати AI-агенту «правила форматування під редактор» створює когнітивний податок на увагу моделі й погіршує візуальну якість і креативність дизайну.

Тому вся архітектура будується на протилежному принципі:

1. **Абсолютна свобода агента (Zero Dialect Tax):**
   - Жодних нових вимог у скілах (`revyme-code-components`) та жодних нових обмежень в Oracle (`src/code/oracle/`).
   - Агент пише чистий, ідіоматичний React/TSX: хуки (`useState`, `useMemo`, `useEffect`), фільтри, `.map()`, `framer-motion`, inline `style={{ ... }}`, змінні стилів `style={cardStyle}`, динамічні тернарники, `<style>{...}</style>`, `clsx(...)` чи класи з `app/globals.css`.
2. **Розумний інтерпретатор на боці білдера (Best-Effort Interpretation):**
   - Білдер аналізує будь-який Code Component «як є» і візуально відкриває **все, що можна інтерпретувати та змінити безпечно**.
   - Якщо логіка або рендеринг не піддаються безпечній візуальній інтерпретації (наприклад, WebGL/Three.js `<canvas>`, імперативний DOM, зовнішній CDN-бандл) — білдер коректно відступає (fallback) у стандартний режим редагування пропсів / Monaco-коду.
3. **Недоторканність JS-логіки:**
   - Візуальне редагування ніколи не перезаписує хуки, хендлери, обчислення чи динамічні вирази всередині `style={{ ... }}`.
   - Усі записувальні операції виконуються **хірургічним byte-range splice** — за межами редагованого атрибута або CSS-правила файл залишається незмінним байт-у-байт.

---

## 2. Ключове архітектурне рішення: Гібридний режим (Live React + AST), а не статичний `Renderer.ts`

### Чому статичний рендеринг Design Component не підходить

Реальні AI-написані Code Components (наприклад, `components/HeroInteractiveShowcase.tsx:234-340` або інтерактивна галерея з фільтрами) містять:
- локальний стан (`useState`, `activeCategory`, `currentIndex`);
- похідні масиви (`useMemo(() => works.filter(...))`) та `.map()` по локальних константах чи CMS-даних;
- обчислювані стилі (`minHeight: isMobile ? '100svh' : '840px'`, `background: radial-gradient(..., ${accentGlow})`);
- умовний рендеринг (`{isOpen && <Modal />}`), `AnimatePresence`, іконки з `lucide-react`.

Статичний `src/canvas/Renderer.ts` не виконує JavaScript/React. При спробі відрендерити такий файл як Design Component користувач побачить порожній або зламаний макет без карток, фільтрів і реального вигляду.

### Гібридна архітектура (Live React Render + AST Inspector)

У Revyme **вже існують обидва рушії**:
- **Живе виконання React у sandbox iframe:** `src/canvas/code-component-runtime.ts` + `src/canvas-sandbox/sandbox-code-host.ts` (включно з `framer-motion`, `next-intl` через `_runtimeLocale`/`_runtimeMessages`, CMS-колекціями через `_runtimeCmsCollections`, `useTheme`).
- **AST-аналіз, панель стилів, CSS-класи та CMS-біндінги:** `src/code/parsing/parser.ts`, `src/code/parsing/css-rules-parser.ts`, `src/editor/controls/ControlProvider.tsx`, `src/editor/tools/StylesTool/SelectorBar.tsx`, `src/editor/controls/cms-binding-scope.ts`.

Гібридний режим поєднує їх в один цикл без дублювання інфраструктури:

```mermaid
flowchart TD
    FS["ProjectFS (components/Gallery.tsx + app/globals.css)"] --> CL["analyzeCodeComponentVisualMode()"]
    CL -->|"Level 0 (WebGL / CDN / opaque)"| MON["Standard Code Overlay (ComponentEditorOverlay / Props)"]
    CL -->|"Level 1 / Level 2"| MODE["Visual Code Component Mode"]

    FS -->|"AST parse (inspect mode)"| AST["Parser -> CanvasNode Tree + dynamicStyleKeys + detectedClasses + CMS scope"]
    FS -->|"Babel compile + AST id-stamping"| LIVE["Sandbox Live React Mount (with instance props / @controls defaults)"]

    LIVE -->|"Real DOM + data-cc-id + data-cc-clone"| HIT["Sandbox Hit-Test, rectCache & Computed Styles"]
    AST --> LAY["Left Panel: Layers (with .map / conditional badges)"]
    AST --> CTRL["ControlProvider + StylesTool + SelectorBar + CMS Bindings"]
    HIT --> CTRL

    CTRL -->|"60fps scrub"| LPREV["Sandbox Live Patch (DOM / live-selector CSS across all .map clones)"]
    CTRL -->|"commit edit"| MQ["Mutation Queue (surgical splice mutations)"]
    MQ --> GEN["code-component-surgical-gen.ts + class-style-gen.ts"]
    GEN -->|"byte-range splice (0 JS logic touched)"| FS
```

---

## 3. Класифікатор придатності та точка входу

### 3.1. Новий модуль `src/code/components/visual-editability.ts`

Чиста функція `analyzeCodeComponentVisualMode(code: string): CodeComponentVisualReport` виконується за `< 2ms` по Babel AST і класифікує файл на 3 рівні:

```ts
export type VisualEditabilityLevel = 0 | 1 | 2;

export interface CodeComponentVisualReport {
  level: VisualEditabilityLevel;
  reason: string;
  /** Кількість редагованих JSX-елементів (HTML / motion.*) у головному дереві */
  editableElementCount: number;
  /** Чи знайдено <style> або className у компоненті */
  hasCssClasses: boolean;
  /** Чи знайдено CMS-імпорти (@/cms/*.json) або CMS .map() */
  hasCmsBindings: boolean;
  /** Чи виявлено елементи, які безпечно переставляти (Level 2) */
  supportsStructuralReorder: boolean;
}
```

#### Критерії класифікації

| Рівень | Умови (AST-перевірка) | Що відкривається |
|---|---|---|
| **Level 2: Visual + Structure** | Валідний TSX; файл не є CDN-посиланням; головний експортований компонент повертає JSX-дерево, що містить `>= 2` стандартних HTML/`motion.*` елементів (не `<canvas>`-only / WebGL / `three` / `@splinetool/runtime`); відсутній імперативний рендер через `innerHTML` або суцільний `React.createElement`; є статичні контейнери з `>= 2` дочірніми JSX-елементами для безпечного reorder. | **Visual Code Component Editor** з повним редагуванням статичних стилів, CSS-класів, CMS-біндінгів і безпечним reorder/move. |
| **Level 1: Visual Styles Only** | Валідний JSX із `>= 1` HTML/`motion.*` елементом, але структура надто динамічна для безпечної перестановки (кілька `return`-гілок, кастомні рендер-хелпери, усередині тільки одиночні обгортки або 100% динамічні діти). | **Visual Code Component Editor (Styles Only)** — вибір елементів, редагування статичних стилів/класів та інспекція CMS працюють; drag-reorder заблокований із поясненням. |
| **Level 0: Code Only** | Синтаксична помилка; CDN URL-компонент; імпорти `three` / `@splinetool/runtime` або єдиний `<canvas>`-root без UI-оверлею; `0` стандартних JSX-елементів; імперативний рендер (`document.createElement`, `dangerouslySetInnerHTML`-only). | **Стандартна поведінка Revyme:** підсвітка `ComponentPropsTool` при подвійному кліку або відкриття `ComponentEditorOverlay` (Monaco). |

### 3.2. Маршрутизація в `src/canvas/component-navigation.ts`

Зараз `enterComponentFile()` (`src/canvas/component-navigation.ts:449-466`) робить безумовний ранній вихід при `hasComponentControls(compCode)`.

Нова логіка:
1. Якщо `compCode && hasComponentControls(compCode)`:
   - Запустити `const report = analyzeCodeComponentVisualMode(compCode)`.
   - Якщо `report.level === 0` (або користувач явно натиснув «Edit Code» у меню/панелі) → поточний шлях (`revealComponentTool` / `openCodeEditor`).
   - Якщо `report.level >= 1`:
     - Зберегти контекст екземпляра в новий стор `codeComponentInspectContextAtom` (`instanceProps`, `instanceWidth`, `instanceHeight`, `instanceNodeId`, `editabilityReport`, `interactionMode: 'select' | 'interact'`).
     - Перемкнути `activeFilePathAtom` на `componentFilePath` із пушем у `componentBreadcrumbAtom` (точно так само, як для Design Component, щоб кнопка «Назад на сторінку» й відновлення камери працювали ідентично!).

**Критична деталь UX:** при подвійному кліку по екземпляру на сторінці ми передаємо в `codeComponentInspectContextAtom` **реальні пропси цього екземпляра** з `extractCodeComponentProps(instanceNode)` (`src/canvas/CodeComponentHost.tsx:51-170`, включно з живими CMS-значеннями та слотами). Якщо компонент відкрито з `LibraryPanel` (без екземпляра), використовуються дефолти з `extractControlDefaults(controls)`. Користувач бачить у редакторі **саме ту галерею з тими самими даними, по якій клікнув**.

---

## 4. Шар 1: Режим AST-парсингу для Code Components (`src/code/parsing/`)

Не створюємо окремий парсер із нуля — розширюємо існуючий `parseCode()` у `src/code/parsing/parser.ts` прапорцем `options?: { codeComponentInspect?: boolean }`.

### 4.1. Розмежування статичних і динамічних стилів (`extractStyles`)

Зараз `extractStyles()` (`src/code/parsing/parser.ts:4873-4965`) трактує `Identifier` як `var:<name>`, `MemberExpression` як `token:<obj>.<prop>`, а `Identifier ? StringLiteral : StringLiteral` як `condvar:...`. Для Design Components це правильно, але для Code Components (наприклад `minHeight: isMobile ? '100svh' : '840px'` або `color: activeBusiness.accentColor`) створює хибні прив’язки й небезпеку перезапису коду.

Розширення `CanvasNode` (`src/code/parsing/parser.ts`):
```ts
/** Властивості всередині style={{ ... }}, значення яких є JS-виразами (read-only у StylesTool).
 *  Ключ = camelCase CSS-властивість, значення = сирий фрагмент коду для тултіпа. */
dynamicStyleKeys?: Record<string, string>;

/** True, якщо атрибут style передано як змінну/виклик (style={cardStyle} або style={getStyle(i)}),
 *  а не літерал ObjectExpression. */
hasDynamicStyleObject?: boolean;

/** Сирий вираз для style={...}, якщо hasDynamicStyleObject === true. */
dynamicStyleObjectExpr?: string;

/** Статичні імена класів, витягнуті з динамічного className={clsx('btn', active && 'btn-active')}.
 *  Їхні CSS-правила можна редагувати в SelectorBar, але видалити з JSX через UI не можна. */
detectedDynamicClasses?: string[];

/** Чистий AST-ідентифікатор для елементів без data-id (для лінивої ін'єкції при першій правці). */
ephemeralAstId?: string;

/** Байтовий діапазон openingElement та всього JSXElement у вихідному файлі (для surgical splice). */
sourceRange?: {
  elStart: number;
  elEnd: number;
  openStart: number;
  openEnd: number;
  tagNameEnd: number;
};

/** Можливості безпечного редагування конкретного вузла в Code Component mode. */
codeEditCaps?: {
  canEditStaticStyles: boolean;
  canEditClasses: boolean;
  canReorderInParent: boolean;
  canReparent: boolean;
  /** Ідентифікатори локального scope (напр. ['item', 'idx']), від яких залежить піддерево */
  boundScopeVars?: string[];
  /** Якщо вузол лежить усередині .map() або умовного рендера */
  structuralContext?: 'static' | 'map-root' | 'map-descendant' | 'conditional' | 'helper-component';
};
```

У режимі `codeComponentInspect: true` функція `extractStyles()` працює строго:
1. `StringLiteral`, `NumericLiteral`, унарний мінус над `NumericLiteral`, `TemplateLiteral` без виразів → потрапляють у `node.styles` (**вільно редагуються**).
2. `SpreadElement` (`...style`, `...baseCard`) → пропускається при зчитуванні, зберігається на своєму місці при записі.
3. CMS-вираз `item.field` (коли елемент усередині CMS `.map()`) → потрапляє у `node.styleBindings` (показується як стандартна CMS-прив’язка).
4. **Будь-який інший вираз** (`ConditionalExpression`, `Identifier`, `MemberExpression`, `TemplateLiteral` із `${...}`, `CallExpression`) → потрапляє в `node.dynamicStyleKeys[key] = code.slice(val.start, val.end)`.
5. Якщо `style={expr}` і `expr.type !== 'ObjectExpression'` → `node.hasDynamicStyleObject = true`, `node.dynamicStyleObjectExpr = code.slice(expr.start, expr.end)`.

### 4.2. Витягування класів із динамічного `className`

Розширюємо `extractClassNameAttr()` (`src/code/parsing/parser.ts:1336-1359`):
- Статичний `className="gallery-card elevated"` → як зараз: `node.className`, `node.classList` (можна додавати/видаляти класи й редагувати їхні правила).
- Динамічний `className={clsx('filter-btn', isActive && 'filter-btn-active')}` або ``className={`card ${selected ? 'is-selected' : ''}`}`` →
  - `node.classNameExpression` зберігає сирий вираз (як зараз);
  - рекурсивний обхід AST-виразу збирає всі строкові літерали та статичні частини `TemplateLiteral` (фільтруючи валідні CSS-ідентифікатори, ігноруючи умови `=== '...'` ліворуч від `?`) → записує в `node.detectedDynamicClasses = ['filter-btn', 'filter-btn-active']`.
  - У `SelectorBar` ці класи відображаються як пігулки з міні-іконкою коду `⟨⟩` (без кнопки `×` на видалення з JSX), і клік по `.filter-btn-active` відкриває в панелі стилів редагування CSS-правила `.filter-btn-active` у `<style>` або `app/globals.css`!

### 4.3. Data-Flow трекінг похідних CMS-змінних

Зараз у `src/code/parsing/parser.ts:1921-1944` і `2938-2970` розпізнаються лише прямі `import works from '@/cms/works.json'` та `useState` з іменем `items*`, а fallback `cmsImports.size === 1` на рядку `2960` може помилково прив’язати непов’язаний локальний масив `CATEGORIES.map(...)` до CMS.

Додаємо легкий **однопрохідний taint-аналіз змінних** (`traceDerivedCmsVars(ast, cmsImports)`):
1. Починаємо з `cmsVarToSlug = new Map(cmsImports)` (імпорти `@/cms/<slug>.json`).
2. Проходимо `VariableDeclarator` у тілі компонента (до фіксованої точки, макс. 3 ітерації):
   - `const filtered = works.filter(...)` → `filtered` успадковує slug `works`.
   - `const sorted = [...filtered].sort(...)` → `sorted` успадковує slug `works`.
   - `const visible = useMemo(() => active === 'all' ? works : works.filter(...), [active])` → якщо `return`/expression усередині `useMemo` посилається на змінну з `cmsVarToSlug` (і не змішує різні колекції), `visible` успадковує slug `works`.
   - `const [rows, setRows] = useState(works)` → `rows` успадковує slug `works`.
   - **Контрприклад:** `const categories = ['all', 'design', 'dev']` або `Array.from(new Set(works.map(w => w.category)))` — якщо у ланцюжку є `.map(...)` (проєкція в скаляри/рядки, а не фільтрація рядків колекції), змінна **НЕ** позначається як колекція рядків `works`! Це критичний захист від хибних CMS-біндінгів на кнопках фільтрів категорій.
3. У режимі `codeComponentInspect: true` **вимикаємо** сліпий fallback `if (!cmsSlug && cmsImports.size === 1)` (`parser.ts:2960`).
4. **Результат:** `{filtered.map((item) => <article><h3>{item.title}</h3></article>)}` автоматично встановлює `collectionList` на контейнері, `isCollectionTemplate = true` на картці та її дітях, і розпізнає `node.binding` (`title`), `node.attrBindings` (`src → image`), `node.styleBindings` (`backgroundColor → accentColor`). Увесь існуючий UI CMS-панелі ([cms-binding-scope.ts](file:///D:/revyme-fork/revyme-builder-fork/src/editor/controls/cms-binding-scope.ts)) підхоплює це без змін.
5. **Опціонально (для prop-driven CMS):** якщо Code Component отримує масив через prop (`items`), а на батьківській сторінці цей екземпляр мав `propBindings` (наприклад `items={works}`), передаємо `propCmsMap: { items: 'works' }` через `codeComponentInspectContextAtom` у початкову мапу `cmsVarToSlug` — і тоді навіть повністю перевикористовуваний `<InteractiveGallery items={works} />` покаже всі CMS-біндінги!

### 4.4. Ефемерні ідентифікатори й лінива ін’єкція `data-id`

Агент не зобов’язаний писати `data-id` на кожному тегу в Code Component, і ми не повинні модифікувати файл тільки через те, що користувач його відкрив подивитися.

- Кожному JSX-елементу в AST, який не має `data-id`, присвоюється детермінований **ефемерний ID** на основі його позиції/індексу обходу JSX в AST: `__cc_<index>` (наприклад, `__cc_0`, `__cc_1`, `__cc_2`).
- І парсер (`parser.ts`), і compile-time інструментатор (`code-component-runtime.ts`) використовують **один спільний детермінований хелпер** `assignCodeComponentElementIds(ast)` (той самий порядок pre-order обходу `JSXElement`), тому ID у `CanvasNode` та в живому DOM пісочниці збігаються **1-в-1 без жодного запису на диск**.
- Як тільки користувач робить **першу візуальну правку** елемента з ефемерним `__cc_7`, мутація атомарно в одному splice додає стабільний `data-id="card-a1b2c3"` (використовуючи `generateNodeId` + `sourceRange.tagNameEnd`) і одразу застосовує правку (стиль/клас/reorder). Решта неторкнутих тегів у файлі залишаються чистими.

---

## 5. Шар 2: Живий рендер, інспекція та `.map()` клони в `canvas-sandbox`

### 5.1. В’юпорти та стан інспектора

1. **Новий стор `src/code/stores/code-component-inspect-store.ts`:**
   ```ts
   export interface CodeComponentInspectContext {
     filePath: string;
     editability: CodeComponentVisualReport;
     /** Пропси екземпляра, з якого відкрили редактор (або дефолти @controls) */
     previewProps: Record<string, any>;
     /** Ширина/висота артборда інспектора (початково з екземпляра або @defaultWidth) */
     artboardWidth: number;
     artboardHeight: number | 'auto';
     /** 'select' = кліки вибирають вузли; 'interact' = кліки проходять у React-компонент (фільтри, таби) */
     interactionMode: 'select' | 'interact';
     /** Індекс активного DOM-клону, якщо вибраний вузол знаходиться всередині .map() */
     activeCloneIndex: number;
     /** Опціональна мапа propName -> cmsSlug, якщо екземпляр отримав CMS-дані через проп */
     propCmsMap?: Record<string, string>;
   }
   ```
2. **Оновлення `visibleViewportsAtom` (`src/code/stores/viewport-store.ts:259-271`):**
   - Коли `isComponentFilePath(filePath)` і `hasComponentControls(code)` (немає `variantConfig`), повертати один артборд:
     ```ts
     [{
       id: 'desktop',
       label: 'Component',
       width: inspectCtx?.artboardWidth ?? defaultWidth ?? 1200,
       isPrimary: true,
       order: 0,
       x: 0,
       y: 0,
     }]
     ```
   - У тулбарі інспектора користувач може перемикати ширину артборда (`Desktop 1280` / `Tablet 810` / `Mobile 390` / `Instance`) або тягнути край артборда — це оновлює `__canvasViewportWidth` і реальну ширину контейнера в iframe, що дозволяє візуально інспектувати й редагувати `@media`-правила всередині Code Component!

### 5.2. Babel-інструментація при компіляції (`src/canvas/code-component-runtime.ts`)

Коли `compileCodeComponent(code, name, { inspectMode: true })` компілює компонент для Visual Code Component Mode:
- До Babel-трансформації додається легкий плагін `codeComponentInspectPlugin`:
  - Обходить `JSXElement` у тому ж детермінованому порядку, що й `assignCodeComponentElementIds(ast)`.
  - Для кожного HTML/`motion.*` елемента (крім `<style>`, `<script>`, `<Fragment>`, `<AnimatePresence>`):
    - якщо вже є статичний `data-id="X"` → додає `data-cc-id="X"` (і `data-node-id="X"` якщо відсутній);
    - якщо `data-id` немає → інжектує `data-cc-id="__cc_<N>"`.
  - Це існує **тільки в компільованому JS у пам’яті пісочниці** і ніколи не потрапляє в production-збірку чи вихідний файл.

### 5.3. Hit-Testing, `rectCache` і зв’язані клони `.map()` у `canvas-sandbox`

У `src/canvas-sandbox/sandbox-code-host.ts` + `bridge-sandbox.ts` додається режим `mountCodeComponentInspector(container, code, props, vpWidth, interactionMode)`:

1. **Вимірювання прямокутників (`rectCache`):**
   - Після монтування та на кожному DOM-settle (`MutationObserver` / `ResizeObserver`, коли користувач клікнув фільтр у режимі `Interact` або змінив стиль) пісочниця збирає всі `[data-cc-id]` усередині артборда.
   - Оскільки в `.map()` може бути `K` елементів із тим самим `data-cc-id="gallery-card"`:
     - кожному DOM-елементу присвоюється індекс появи `cloneIdx` (`0..K-1`);
     - у `rectCache` основний ключ `:${ccId}` вказує на активний клон (`cloneIdx === activeCloneIndex`, дефолт `0`), а всі решта клонів передаються в окремий `linkedCloneRects: Map<ccId, DOMRect[]>` для малювання тонкої пунктирної рамки (як у CMS Collection List);
     - елементи, які зараз не відрендерені в DOM (наприклад, прихована гілка `{isOpen && <Modal />}`), залишаються видимими в Layers із приглушеною іконкою «Hidden in current state» — користувач може або клікнути їх у Layers і змінити стилі, або перемкнутися в `Interact`, відкрити модалку і редагувати її наживо!
2. **Перехоплення подій (`Select` vs `Interact`):**
   - У режимі **`Select`** (за замовчуванням): capture-phase listener на контейнері артборда перехоплює `mousedown`/`click`, знаходить найближчий `[data-cc-id]`, визначає його `(ccId, cloneIdx)` і шле в parent `nodeMouseDown` — працює стандартний `SelectionOverlay`, hover-підсвітка, навігація по батькам, права панель і **`Alt+Click` для прив’язки елемента до внутрішнього чату агента** (ця комбінація не зачіпається).
   - У режимі **`Interact`** (активується перемикачем на нижньому острівку `BottomToolbar`): події миші не перехоплюються інспектором — клік реально перемикає фільтр галереї, відкриває акордеон, наводить hover, перемикає таб. Після зміни DOM `MutationObserver` автоматично оновлює `rectCache` і `linkedCloneRects`. Коли користувач деактивує `Interact` на нижньому острівку — повертається режим виділення й редагування поточного відкритого стану.
3. **60fps Live Scrubbing (`updateStyleLive`):**
   - При перетягуванні слайдера в `Inline`-таргеті для `ccId`: пісочниця через новий RPC-метод `patchCodeComponentLiveStyles(ccId, styles)` застосовує стилі одночасно до **всіх** `document.querySelectorAll('[data-cc-id="..."]')` (або через `<style data-canvas-live-selector>[data-cc-id="..."] { ... !important }</style>`), щоб усі 6 карток галереї плавно змінювали `borderRadius` чи `padding` на 60fps без перекомпіляції React!
   - При редагуванні CSS-класу в `SelectorBar`: працює вже існуючий механізм `<style data-canvas-live-selector>` (`setCanvasClassesCSS` / `injectCSS`).
   - На `mouseup` (commit) live-оверлей очищується після того, як файл перекомпілювався й оновився.

---

## 6. Шар 3: Хірургічні мутації (`src/code/generation/code-component-surgical-gen.ts`)

Головне правило цього шару: **жодного повного `generate(ast)` по файлу Code Component**. Усі правки — чисті функції `(code, ...args) => code` через точковий splice по AST-офсетах `node.start` / `node.end`.

### 6.1. Ліниве закріплення `data-id` (`ensureNodeDataIdSurgical`)

Якщо `nodeId` починається з `__cc_`:
1. Парсимо AST, знаходимо відповідний `JSXElement` за індексом обходу.
2. Генеруємо стабільний ID `const stableId = generateNodeId(getTagPrefix(tag))`.
3. Вставляємо ` data-id="${stableId}"` прямо в `openingElement.name.end`.
4. Повертаємо `{ code, stableId }` — і одразу оновлюємо `selectedIdsAtom` зі старого `__cc_N` на `stableId`, щоб виділення не злетіло після першої правки.

### 6.2. Хірургічне редагування inline-стилів (`updateCodeComponentStyleSurgical`)

Отримавши `(code, nodeId, styleChanges)`:
1. Знаходимо `JSXElement` (за `data-id` або `__cc_N`).
2. Перевіряємо кожен ключ у `styleChanges`:
   - Якщо у `style={{ ... }}` цей ключ має **динамічне значення** (не літерал) і не передано явний прапорець `forceDetachDynamic: true` → **пропускаємо** цей ключ і логуємо `trace.action('cc-surgical:skip-dynamic-key', ...)`. Логіка захищена подвійно: і в UI, і в генераторі!
3. Три випадки атрибута `style` на тегу:
   - **Випадок A — є `style={{ ... }}` (`ObjectExpression`):**
     - Оновлюємо значення існуючих літеральних ключів точковим splice їхніх `[prop.value.start, prop.value.end]`.
     - Видаляємо ключі з `value === ''` (Інваріант #3 Revyme) точковим splice відповідної `ObjectProperty` разом із комою.
     - Нові ключі вставляємо перед першим `...spread` (якщо є `...style`), або в кінець об’єкта перед `}`.
   - **Випадок B — `style` відсутній:**
     - Вставляємо ` style={{ key: 'val' }}` перед `>` / `/>` у `openingElement`.
   - **Випадок C — `style={cardStyle}` (змінна або вираз, не `ObjectExpression`):**
     - Точково замінюємо `[expr.start, expr.end]` на `{ ...${rawExpr}, ${serializedNewProps} }`. Оригінальний об’єкт `cardStyle` зберігає свою динаміку, а візуальні правки лягають чистим перекриттям поверх нього.

### 6.3. Редагування CSS-класів та `<style>`

- **CSS-правила у `app/globals.css` або `<style>{`...`}</style>` усередині Code Component:**
  - Повністю перевикористовуємо вже існуючий `src/code/generation/class-style-gen.ts` (`updateClassRuleInCode`, `removeClassRuleInCode`) — він уже працює через точковий byte-range splice без переформатування файлу!
- **Зміна `className` на вузлі:**
  - Якщо `className` статичний (`StringLiteral`) або відсутній → `setNodeClassNameInCode` (точковий splice).
  - Якщо `className` динамічний (`className={clsx(...)}`) → додавання/видалення класів на самому JSX-тегу заблоковане (`canEditClasses: 'rules-only'`), але редагування CSS-правил для всіх `detectedDynamicClasses` повністю доступне.

### 6.4. Безпечний Reorder та Move (`reorderCodeComponentNodeSurgical`)

Перед дозволом drag-reorder у Layers або на канвасі викликається `checkStructuralMoveSafety(ast, sourceNodeId, targetParentId)`:

1. **Перевірка джерела:**
   - Джерело має бути прямим `JSXElement` (або єдиним `JSXElement` усередині умовного слота `{cond && <El/>}`) серед `children` свого батька.
   - Не можна виривати корінь `return (...)` самого компонента або переміщати вузол із тіла іншої локальної функції-хелпера в іншу функцію.
2. **Перевірка лексичного scope (головний запобіжник від `ReferenceError`):**
   - Збираємо всі локально зв’язані змінні від батьківських функцій/колбеків між спільним предком (LCA) і `sourceNode` (наприклад, параметри `(item, idx)` із `.map()`).
   - Якщо `targetParent` знаходиться **поза** цим `.map()`-колбеком, перевіряємо чи містить піддерево `sourceNode` хоча б один вільний ідентифікатор із цих змінних (`item`, `idx`).
   - Якщо містить → **заборонено** (`reason: 'Uses loop variable "item" outside .map() scope'`).
   - Якщо перестановка відбувається **всередині того самого батька** (наприклад, поміняти місцями заголовок і картинку всередині картки, або поміняти місцями блок фільтрів і сітку галереї) — scope не змінюється, **дозволено завжди**!
3. **Хірургічний запис перестановки:**
   - Замість `generate(ast)` по всьому файлу беремо точні `[start, end]` зрізи вихідного тексту для переміщуваного слота (з урахуванням відступу рядка) і вставляємо його в цільову позицію всередині `targetParent.children` — **жоден рядок коду поза межами цих двох рядків не змінюється**.

### 6.5. CMS-біндінги в Code Components

- **Інспекція (Етап 2A):** усі розпізнані `node.binding` (текст `{item.title}`), `node.attrBindings` (`src={item.image}`), `node.styleBindings` (`color: item.accent`) і `collectionList` відображаються у правій панелі точно так само, як у звичайних CMS-списках Revyme.
- **Перепідключення поля (Етап 2B):** заміна `{item.oldField}` → `{item.newField}` або `src={item.oldImg}` → `src={item.newImg}` виконується точковим splice відповідного `MemberExpression` (`[expr.start, expr.end]`), не чіпаючи `.filter()`/`.sort()`/`useMemo()` логіку компонента.

### 6.6. Інтеграція з `mutation-queue.ts`

Додати в `src/code/mutation/mutation-queue.ts` розпізнавання активного режиму Code Component (`isCodeComponentSource(code)`):
- `updateStyles` → роутинг у `updateCodeComponentStyleSurgical` замість стандартного `updateNodeInCode` (зберігає повну сумісність з undo/redo `history.ts`, коалесингом та `projectFS`).
- `reorderNode` / `moveNode` → роутинг у `reorderCodeComponentNodeSurgical` із попередньою перевіркою `checkStructuralMoveSafety`.
- `updateClassRule` / `removeClassRule` → працює без змін через існуючу гілку `class-style-gen.ts`.

---

## 7. Шар 4: UI/UX інтеграція в редакторі

### 7.1. Верхня панель (Header / Breadcrumb) та нижній острівець (`BottomToolbar`)

Коли активний Visual Code Component Mode, шапка над канвасом показує:
```text
[ ← Home ] › InteractiveGallery    [ Visual | Code ]   [ 1200px ▾ ]
```
- **`Visual | Code`**: миттєве перемикання між візуальним інспектором і Monaco (`ComponentEditorOverlay`) без втрати контексту.
- **`1200px ▾`**: пресети ширини артборда (`Instance`, `Desktop 1280`, `Tablet 810`, `Mobile 390`) + кнопка «Reset state» (перемонтовує компонент у початковий стан).
- **Інформаційний бейдж рівня (для Level 1):** компактна підказка *«Styles mode — dynamic layout»*, щоб користувач розумів, чому drag-reorder вимкнено для цього конкретного компонента.

**Перемикач інтерактивності на нижньому острівку ([src/editor/BottomToolbar.tsx](file:///D:/revyme-fork/revyme-builder-fork/src/editor/BottomToolbar.tsx)):**
- У `BottomToolbar.tsx` поруч із `ThemeSwitcher` / `SaveButton` (через штатний `ToolButton` + `<Separator />`) показується кнопка-тогл **`Interact`** (активує/деактивує інтерактивність на канвасі; видима у Visual Code Component Mode):
  - **Вимкнено (дефолт — режим `Select`):** кліки вибирають внутрішні елементи компонента для стилізації, `Alt+Click` штатно прив’язує елемент до чату внутрішнього агента.
  - **Увімкнено (активний стан кнопки — режим `Interact`):** кліки й hover проходять напряму в живий React-компонент (можна перемкнути фільтр, відкрити таб/модалку), після чого користувач вимикає тогл і редагує елементи в новому стані.

### 7.2. Ліва панель (Layers)

Стандартна `LayersPanel` працює з `nodesAtom`, доповнена трьома візуальними підказками для Code Components:
- Іконка циклу `↻` біля контейнера з `.map()` (і бейдж колекції, напр. `CMS: works`, якщо це CMS-колекція).
- Іконка розгалуження `⑂` біля умовно відрендерених вузлів (`{isOpen && ...}`), із приглушенням, якщо вузол зараз не присутній у DOM.
- Заборона drop-індикатора в Layers, якщо `checkStructuralMoveSafety` повертає `false` (із коротким тултіпом, напр. *«Використовує `item` із циклу»*).

### 7.3. Права панель (`StylesTool` + `SelectorBar` + CMS)

- **Властивості з `dynamicStyleKeys`:** відображають значення з computed styles (приглушено) + компактний бейдж `⚡ Dynamic` (при наведенні показує сирий вираз, напр. `isMobile ? '100svh' : '840px'`). Ввід заблокований від випадкової правки; у контекстному меню властивості є явна опція *«Перейти до коду»* (відкриває Monaco на відповідному рядку).
- **CSS-класи в `SelectorBar`:**
  - Статичні класи з `className="..."` — повне керування (додати/зняти/редагувати правила та стани `:hover`, `:active`, `@media`).
  - Класи з `detectedDynamicClasses` (витягнуті з `clsx(...)`) — пігулки з іконкою `⟨⟩`: клік відкриває редагування їхнього CSS-правила (наприклад `.filter-btn.is-active`), але зняти клас із JSX-виразу не можна.
- **Пропси компонента (`@controls`):** у правій панелі, коли вибрано корінь компонента (або через окрему вкладку *Preview Props*), користувач може крутити `@controls` пропси прямо під час візуального редагування, щоб бачити компонент у різних конфігураціях.
- **CMS-біндінги:** показуються штатними фіолетовими пігулками `ControlProvider` / `CmsBindButton` без створення паралельного UI.

---

## 8. План поетапного впровадження

### Етап 1 (MVP): Класифікатор + Live Visual Style & Class Inspector
**Мета:** Подвійний клік по AI-галереї або `HeroInteractiveShowcase` відкриває живий візуальний редактор, де можна клікати елементи, перемикати `Select/Interact` і безпечно редагувати всі статичні inline-стилі та CSS-класи (включно з клонами `.map()`).
- [ ] `src/code/components/visual-editability.ts` (+ unit-тести на Level 0 / 1 / 2 кейси, включно з `HeroInteractiveShowcase.tsx`, WebGL, галереєю).
- [ ] `src/code/stores/code-component-inspect-store.ts` + оновлення `visibleViewportsAtom` та `enterComponentFile()`.
- [ ] Розширення `parser.ts` (`codeComponentInspect` режим: `dynamicStyleKeys`, `hasDynamicStyleObject`, `detectedDynamicClasses`, `sourceRange`, `ephemeralAstId`).
- [ ] `codeComponentInspectPlugin` у `code-component-runtime.ts` + інспектор-режим у `sandbox-code-host.ts` (`rectCache`, `linkedCloneRects`, `Select`/`Interact`, `patchCodeComponentLiveStyles`).
- [ ] `src/code/generation/code-component-surgical-gen.ts` (`ensureNodeDataIdSurgical`, `updateCodeComponentStyleSurgical`) + роутинг у `mutation-queue.ts`.
- [ ] UI: перемикач `Visual | Code` у шапці, тогл інтерактивності `Interact` на нижньому острівку (`src/editor/BottomToolbar.tsx`), бейдж `⚡ Dynamic` у `StylesTool`, підтримка `detectedDynamicClasses` у `SelectorBar`.

### Етап 2: CMS-біндінги в Code Components
**Мета:** Елементи всередині відфільтрованого/відсортованого CMS `.map()` показують свої CMS-біндінги на правій панелі та дозволяють безпечно перемикати поля.
- [ ] `traceDerivedCmsVars()` у `parser.ts` (трекінг `useMemo`, `.filter`, `.sort`, `.slice`, `useState`, захист від `.map()`-проєкцій) + вимкнення хибного `cmsImports.size === 1` fallback.
- [ ] Передача `propCmsMap` від екземпляра на сторінці для prop-driven CMS-компонентів.
- [ ] Хірургічний splice перепідключення CMS-полів (`rebindCmsFieldSurgical`).

### Етап 3: Безпечний Reorder / Move структури
**Мета:** Можливість переставляти елементи (порядок карток/кнопок/елементів усередині картки, зміна порядку секцій) через Layers та канвас без ризику зламати JS-scope.
- [ ] `checkStructuralMoveSafety()` (AST-аналіз лексичного scope і вільних змінних).
- [ ] `reorderCodeComponentNodeSurgical()` (byte-range splice перестановки JSX-слотів).
- [ ] Інтеграція guard-ів у Layers drag-and-drop та Canvas drag strategies.

---

## 9. Матриця свідомих обмежень (що ми НЕ робимо)

Щоб архітектура залишалася надійною, передбачуваною і не перетворювалася на крихкий двосторонній JS-компілятор:

1. **Не редагуємо довільні JS-вирази в UI:** динамічні стилі (`isActive ? ... : ...`), складні текстові вирази (`{items.length} знайдено`) та обробники (`onClick`) лишаються read-only з кнопкою швидкого переходу до коду.
2. **Не додаємо нові правила агенту:** жодних змін у промптах/скілах чи Oracle, які б обмежували стиль написання Code Components.
3. **Не намагаємося візуально редагувати WebGL / Canvas 2D / імперативний DOM:** такі компоненти чесно отримують Level 0 і відкриваються у звичайному режимі пропсів/коду.
4. **Не робимо повну регенерацію AST файлу:** усі мутації працюють виключно через byte-range splice, гарантуючи нульовий diff у JS-логіці, типах і коментарях.
5. **Не змішуємо Design Component Variants із React-станами Code Component:** замість штучного синтезу `variantConfig` користувач перемикає живі стани компонента через тогл `Interact` на нижньому острівку (`BottomToolbar`) або редагує CSS-класи станів (`.is-active`, `:hover`) через `SelectorBar`.

---

## 10. Стратегія верифікації

- **Unit-тести (Vitest):**
  - Класифікатор `visual-editability.test.ts` (Level 0: Three.js/WebGL/CDN/syntax error; Level 1: multi-return/helper; Level 2: інтерактивна галерея + реальний фікстур `HeroInteractiveShowcase.tsx`).
  - Парсер `parser-code-component-inspect.test.ts` (`dynamicStyleKeys`, `clsx` class extraction, `traceDerivedCmsVars` із `useMemo` + негативний тест на `CATEGORIES.map`).
  - Хірургічні генератори `code-component-surgical-gen.test.ts` — **інваріант byte-for-byte preservation**: перевіряємо, що після редагування стилю, лінивої вставки `data-id` і reorder 100% коду до `return (...)` (імпорти, інтерфейси, хуки, коментарі) лишаються абсолютно ідентичними.
  - Scope-guard `structural-move-safety.test.ts` — підтверджує заборону виносу `item.title` за межі `.map()` і дозвіл reorder усередині картки.
- **Інтеграційні / E2E тести (Playwright):**
  - Подвійний клік по інтерактивній галереї → вибір картки → зміна `borderRadius` і `padding` → перевірка live-оновлення всіх клонів `.map()` → збереження → перевірка, що фільтри галереї після редагування працюють так само.
  - Увімкнення тогла `Interact` на нижньому острівку (`BottomToolbar`) → клік по кнопці фільтра → вимкнення `Interact` → клік по активній кнопці → редагування стилю `.is-active` через `SelectorBar`.
  - Подвійний клік по WebGL-компоненту (наприклад, `Bokeh` / `Smoke`) → коректний fallback у стандартний режим (Level 0).
