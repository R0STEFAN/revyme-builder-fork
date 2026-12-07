# Folder-Backed Projects, Test Cleanup, MCP Compatibility & Stacki-Grade Git/GitHub Workflow (Variant B) — Hardened Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Перевести Revyme на **попапкову систему зберігання (Варіант Б, як у Stacki)**, де кожен проєкт у `data/projects/<id>/` є **власним реальним Git-репозиторієм** із повноцінною роботою з гілками, комітами, push/pull, візуальним вирішенням конфліктів, історією через `git log`, авторизацією на GitHub прямо з білдера (`gh` device-code flow + multi-account pinning), віддаленим створенням репозиторіїв і **синхронізацією всіх проєктів між ПК** через легкий реєстр `revyme-workspace` — одночасно виправивши витік тестових заглушок, очистивши 66 сміттєвих проєктів і зберігши 100% сумісність із MCP v2.

**Architecture:** Кожен проєкт зберігається в `data/projects/<id>/` як реальні файли коду + `.revyme/project.json` + `.git/` (а волатильний/важкий локальний стан: `revision`, `updatedAt`, `_meta/history.json`, `agent-chats.json`, `receipts.json` виноситься в gitignored `.revyme/local/`). Уся взаємодія з Git і GitHub реалізується без сторонніх npm-залежностей через системні `git` (≥2.25) та `gh` (≥2.40.0) із пер-проєктним mutex-локом (`withProjectGitLock`), per-project ізоляцією токенів у `env` дочірнього процесу (`GIT_CONFIG_COUNT` + `!gh auth git-credential`), Branch Parking (`revyme:park:<branch>`) та abort-before-review 3-way конфліктами (за архітектурою `D:\Stacki\stacki`). Браузерний `ProjectFS`, канвас, парсер, Oracle і 280+ MCP v2 інструментів працюють без ламаючих змін.

**Tech Stack:** Node.js ≥22 (`node:fs`, `node:crypto`, `node:child_process`), TypeScript, Vite middleware (`server/api-plugin.ts`), Vitest, SSE (`server/mcp-bridge.ts`), системні **`git` ≥2.25** та **GitHub CLI (`gh`) ≥2.40.0** (0 нових npm-залежностей!).

---

## Global Constraints & Invariants

1. **Zero Data Loss:** Жоден реальний проєкт не змінюється без повного бекапу (`data/_backup-pre-folder-migration-<ts>/`) і 100% байтової SHA-256 верифікації після міграції (включно з існуючими гілками на кшталт `navbar` у `Portfolio v2`).
2. **Zero New Heavy npm Dependencies:** Жодних `simple-git`, `isomorphic-git` або `octokit` — усе через `execFile`/`spawn` системних `git` та `gh` (із вбудованим екраном перевірки залежностей та підказками встановлення).
3. **Zero Global Git/gh Mutation:** Пер-проєктний GitHub-акаунт передається виключно через `env` дочірнього процесу (`GH_TOKEN` + `GIT_CONFIG_COUNT=3`) — **ніколи** не викликається `gh auth switch`, не змінюється `~/.gitconfig`, і токени ніколи не записуються у `.revyme/project.json` чи аргументи CLI.
4. **No Conflict Markers on Disk:** Усі мерджі (гілок і `git pull`) виконуються з `-c merge.conflictStyle=diff3`, зчитують конфліктні ханки і **негайно роблять `git merge --abort`**, щоб маркери `<<<<<<<` ніколи не ламали Babel-парсер та Oracle Revyme.
5. **No Breaking Changes to Canvas / Parser / Oracle / MCP Tools:** `ProjectFS`, `/api/projects/*` і 280+ MCP v2 інструментів зберігають повну сумісність.
6. **No Test Pollution:** Runtime-guard у `server/storage.ts` блокує будь-який Vitest-тест, який намагається писати в `./data` без ізольованого `REVYME_DATA_DIR`.
7. **Windows-Safe Atomic Writes, Long Paths & Watcher Unlocks:** `renameWithRetrySync` (6 ретраїв, 620 мс) + `-c core.longpaths=true` + `--literal-pathspecs` + обов’язковий `watcher.unwatch(id)` перед видаленням папки проєкту (інакше Windows блокує папку з `EBUSY`).
8. **Repo Quality Gates Compliance (`npm run verify`):** Жодного `console.*` у `src/` (тільки `trace.action` / `trace.error` із `@/shared/debug-trace` згідно з `scripts/check-imports.cjs`); сувора ієрархія шарів (`git-client.ts` у `src/backend/`, UI у `src/editor/`); 100% паритет ключів у `packages/editor-i18n/src/locales/{en,uk}.json` (`scripts/check-strings.cjs`).

---

## Архітектурні запобіжники ("годинниковий механізм") — виявлені при ретельному аудиті

Ці 10 деталей виявлені безпосередньо в коді Revyme і закривають усі тонкі місця, де простіші рішення могли б зламатися:

1. **Захист від конфліктів у `.revyme/project.json` (`revision` і `updatedAt` поза Git):**
   - Якщо зберігати `revision` (66 → 67) та `updatedAt` у відстежуваному `.revyme/project.json`, то **кожний** push/pull між ПК 1 і ПК 2 даватиме гарантований merge-конфлікт.
   - **Рішення:** `revision` (локальний CAS-лічильник конкурентності браузер ↔ сервер ↔ MCP) і `updatedAt` живуть виключно у **gitignored `.revyme/local/state.json`**. У відстежуваному `.revyme/project.json` лежать лише стабільні поля (`id`, `name`, `folderId`, `settings`, `githubAccount`, `previewImage`, `createdAt`).
2. **Безконфліктний реєстр `revyme-workspace` (один файл на сутність):**
   - Якщо тримати один монолітний `workspace.json`, створення нового проєкту на ПК 1 і іншого проєкту на ПК 2 дасть merge-конфлікт.
   - **Рішення:** у `.revyme-workspace/` зберігається **по одному маленькому файлу на проєкт** (`projects/<id>.json`) та на папку (`folders/<folderId>.json`). Git мерджить незалежні файли автоматично з **0 конфліктів**.
3. **Нейтралізація застарілого кешу `localStorage` (`src/backend/local-backend.ts`):**
   - `LocalBackend.loadProject(id)` порівнює `localStorage['revyme-project-' + id]` (де пишеться `__revymePersistenceRevision: Date.now()`, а не серверний `revision`) із відповіддю сервера. Якщо після `git checkout`, `git pull`, `git restore` або зовнішньої правки в `localStorage` лишиться старий snapshot із `unsynced: true` або `server.recoveryRevision === null`, старий `localStorage` міг би перетерти свіжі файли з диска!
   - **Рішення:** (а) для `folder` проєктів сервер завжди повертає валідний `revision` (і при завантаженні з диска `server` має пріоритет, якщо `localStorage` не містить явного свіжішого офлайн-драфту після мережевого 5xx); (б) після будь-якої Git-операції (`checkout`/`pull`/`merge`/`restore`) та по SSE `projectSnapshotChanged` браузер викликає `markLocalProjectSynced(id, data, newRevision)` і чистить застарілі `revyme-project-recovery-${id}-*`.
4. **Єдина правда про гілки (`BranchesPanel` + `autosave` + `expectedBranch`):**
   - Зараз `autosave.ts` викликає `projectFS.toEnvelope()` і шле `branches` + `activeBranchId` у `PUT /api/projects/:id`. Якби `BranchesPanel` керував гілками в RAM, а `GitChip` — на диску, вони б перетирали одне одного.
   - **Рішення:** Для folder+git проєктів **Git є єдиним джерелом правди для гілок**:
     - `folder-storage` ігнорує `data.branches` (не перезаписує інші Git-гілки при `PUT`);
     - Кожен `PUT` / `PATCH /api/projects/:id/files` від браузера передає `expectedBranch: projectFS.getActiveBranchId()`. Якщо `HEAD` гілка на диску змінилась (наприклад, через CLI/MCP чи GitChip), сервер повертає `409 BRANCH_MISMATCH` і не дає записати у чужу гілку!
     - `BranchesPanel.tsx` у локальному folder+git режимі викликає `/api/projects/:id/git/branches/*` (після `flushNow()` + `flushAutosave()`), потім виконує `reinitializeFromProjectData()`.
5. **Per-Project Git Mutex (`withProjectGitLock`):**
   - `autosave`, `project-watcher`, `GitChip`, `workspace-registry` та MCP можуть звернутись до Git одночасно і впасти на `.git/index.lock`.
   - **Рішення:** Асинхронний черга-м’ютекс по `projectId` у `server/git/git-tools.ts`, через який проходять усі Git-команди проєкту.
6. **Точний роутинг у `server/api-plugin.ts` (без протікання regex):**
   - Поточний regex у `server/api-plugin.ts:730` (`/^\/api\/projects\/([^/?#]+)(\/duplicate|\/thumbnail|\/bundle)?/`) не має `$` на кінці і може перехопити нові підроути `/api/projects/:id/git/...` або `/api/projects/:id/files`!
   - **Рішення:** Усі нові підроути реєструються **перед** загальним матчем `/api/projects/:id`, а сам загальний матч фіксується з `(?:\/(duplicate|thumbnail|bundle))?(?:\?.*)?$`.
7. **Резолв мініатюр на дашборді без `?projectId=` (`GET /api/uploads/:file`):**
   - Картки на `SelfHostDashboard.tsx` рендерять `<img src="/api/uploads/thumbnail-<id>.jpg?t=..." />` без параметра `projectId`.
   - **Рішення:** `saveProjectThumbnail` пише `thumbnail-<safeId>.<ext>` у `data/projects/<id>/public/uploads/`, а `getUploadFilePath(filename)` автоматично індексує/шукає `data/projects/*/public/uploads/<filename>` (і для `thumbnail-<id>.*` одразу зазирає в папку `<id>`), тож мініатюри автоматично їдуть у Git разом із проєктом і відображаються на іншому ПК без жодної ручної копії!
8. **Власний `.gitignore` репозиторію `revyme-builder-fork`:**
   - Перевірено: у кореневому `.gitignore` вже є `data/` (рядок 9), тож створення `.git/` всередині `data/projects/<id>/` не конфліктує з Git-репозиторієм самого білдера.
9. **Безпечний Pull при наявності некомічених локальних змін:**
   - У `syncAllProjects` перед `git pull` виконується `parkBranch` → `git pull --no-rebase` → `unparkBranch`. Якщо `unpark` конфліктує — stash лишається цілим або конфлікт передається в 3-way модалку без маркерів на диску.
10. **Ізоляція всіх серверних тестів (перевірено `mcp-bridge.test.ts:529`):**
    - Виявлено, що `server/mcp-bridge.test.ts` на рядку 529 робить `GET /api/projects` без ізольованого `REVYME_DATA_DIR` у зовнішньому `beforeEach`. У Task 1 ізолюємо **всі** серверні тест-сьюти (`api-plugin.test.ts`, `local-server.test.ts`, `mcp-bridge.test.ts`), перш ніж увімкнути runtime-guard у `getDataDirs()`.

---

## Аудит поточного стану (факти з коду та диска)

### 1. Що зараз лежить у `data/projects/` (76 файлів)

| Категорія | Кількість | Файли / Назви | Дія при міграції |
|---|---:|---|---|
| **Реальні проєкти користувача** | 7 | `proj-1791960645579-j02nu7` (`portfolio-test2 (Copy)`, 1.1 MB, 65 ф.), `proj-1791527992124-tykiq0` (`portfolio-test2`, 2.1 MB, 61 ф.), `proj-1795767925623-xkqx0q` (`Portfolio v2`, **20.9 MB**, 36 ф., гілка `navbar`), `proj-1792479934977-oegfza` (`Test MCP`, 206 KB, 21 ф.), `proj-1795081483614-4t6x4a` (`Test projects`, 633 KB, 13 ф.), `proj-1795160879401-2c8apt` (`Test new`, **15.8 MB**, 20 ф.), `proj-1794305415944-e92wl0` (`grid test`, 52 KB, 11 ф.) | **Мігрувати в папки + `git init -b main` + перенести гілку `navbar` як справжню Git-гілку!** |
| **Recovery-копії користувача** | 2 | `recovery-proj-1791527992124-tykiq0-18` (1.05 MB, 58 ф.), `recovery-proj-1792479934977-oegfza-95` (206 KB, 21 ф.) | **Мігрувати в папки + `git init`** (або архівувати за вибором у `--dry-run`) |
| **Дефолтний `local.json`** | 1 | `local.json` (`Untitled Website`, 8.1 KB, 7 ф., rev 2) | **Винести окремим рядком у `--dry-run`** (`--purge-default-local` для видалення) |
| **Тестові заглушки (витік із тестів)** | **66** | ~15× `test-ver-*` (`Version Test`), ~15× `test-fifo-*` (`FIFO Test`), ~15× `Imported Bundle Test`, ~15× `Font Bundle Project`, `test-thumb-proj`, `test-website-thumb`, `test-bundle-export`, `test-font-bundle-proj` | **Видалити** разом з осиротілими `data/versions/test-*`, `data/uploads/thumbnail-test-*`, `my-test-font.woff2`, `test-asset-imported.png` |

---

## Цільова структура Варіанту Б (Per-Project Git + Conflict-Free Workspace Registry)

```text
data/projects/
├── .revyme-workspace/                     # Окремий легкий приватний Git-репо (`revyme-workspace`)
│   ├── .git/                              # Синхронізує список усіх проєктів і папки дашборду між ПК
│   ├── .gitignore
│   ├── .gitattributes                     # * text=auto eol=lf
│   ├── projects/                          # По 1 файлу на проєкт => ZERO merge conflicts між ПК!
│   │   ├── proj-1795767925623-xkqx0q.json # { id, name, folderId, repoUrl, defaultBranch, githubAccount }
│   │   └── ...
│   └── folders/                           # По 1 файлу на папку дашборду => ZERO merge conflicts!
│       └── folder-1791269891734-84q6y.json# { id, name, createdAt }
│
└── <projectId>/                           # Кожен сайт — окремий повноцінний Git-репозиторій!
    ├── .git/                              # Реальні Git-гілки (main, navbar, ...), git log, stash parking
    ├── .gitignore                         # Ігнорує .revyme/local/, node_modules/, .next/, .env*, *.tmp.*
    ├── .gitattributes                     # * text=auto eol=lf (чисті diff-и між Windows / macOS / Linux)
    ├── .revyme/
    │   ├── project.json                   # ЛИШЕ стабільні метадані: { id, name, folderId, settings, githubAccount, previewImage, createdAt }
    │   └── local/                         # *** GITIGNORED *** Локальний волатильний / важкий стан ПК
    │       ├── state.json                 # { revision, updatedAt, persistenceRevision } — НІКОЛИ не конфліктує в Git!
    │       ├── history.json               # MCP history.undo/redo (обмежений 25 кроками, НЕ йде в Git!)
    │       ├── agent-chats.json           # Історія локального чату
    │       ├── receipts.json              # Automation CAS idempotency receipts
    │       └── duplicate-origin.json
    ├── app/                               # Реальний Next.js / React код
    │   ├── layout.tsx
    │   ├── page.client.tsx
    │   └── ...
    ├── components/
    ├── cms/
    ├── styles/
    ├── messages/
    ├── plugins/
    ├── overrides/
    ├── icons/
    └── public/
        └── uploads/                       # Усі медіафайли та thumbnail-<id>.* (комітяться в Git!)
```

---

## Мапа файлів (з урахуванням layer-архітектури Revyme)

### Нові серверні модулі (`server/`)
- `server/folder-storage.ts` + `server/folder-storage.test.ts` — попапкове сховище (diff-запис, `.revyme/project.json`, `.revyme/local/state.json`, `public/uploads/`, fallback-читання legacy JSON).
- `server/project-watcher.ts` + `server/project-watcher.test.ts` — `fs.watch` + SHA-256 `echoes()` + автоматичний `unwatch(id)` при видаленні/перемиканні.
- `server/git/git-tools.ts` + `server/git/git-tools.test.ts` — пошук/версії `git` і `gh ≥ 2.40.0`, `withProjectGitLock` м’ютекс, `runGit` (`core.longpaths=true`, `--literal-pathspecs`).
- `server/git/github-auth.ts` + `server/git/github-auth.test.ts` — список акаунтів, in-app `gh auth login --web` device-code (`stdin.end()`, `GH_PROMPT_DISABLED=1`), `buildGitHubChildEnv` (per-project token isolation).
- `server/git/github-repos.ts` + `server/git/github-repos.test.ts` — список репо/орг, `gh repo create --private|--public`, `connectRepository`, hardened `cloneFromGitHub` (із `http.https://github.com/.extraheader`).
- `server/git/git-parking.ts` + `server/git/git-parking.test.ts` — Branch Parking (`revyme:park:<branch>`).
- `server/git/git-operations.ts` + `server/git/git-operations.test.ts` — статус, вибірковий коміт (`--pathspec-from-file`), гілки, Incoming (`ls-remote` + `--no-tags --no-write-fetch-head`), Push, Pull.
- `server/git/git-conflicts.ts` + `server/git/git-conflicts.test.ts` — `-c merge.conflictStyle=diff3` парсер ханків + негайний `git merge --abort` + застосування вибору користувача.
- `server/git/git-history.ts` + `server/git/git-history.test.ts` — `git log` граф, diff коміту, неруйнівне відновлення файлу/проєкту (`read-tree` / `restore`).
- `server/git/workspace-registry.ts` + `server/git/workspace-registry.test.ts` — пофайловий `.revyme-workspace/{projects,folders}` + **Sync All Projects**.
- `scripts/migrate-projects-to-folders.ts` — очищення 66 заглушок + бекап + міграція + `git init` + перенесення гілки `navbar` + SHA-256 верифікація.

### Нові модулі клієнта (`src/` — суворо за правилами `scripts/check-imports.cjs` і `check-strings.cjs`!)
- `src/backend/git-client.ts` — типізований API-клієнт (у шарі `backend`, щоб і `editor`, і `code` могли його використовувати без порушення `LAYERS`).
- `src/editor/git/GitChip.tsx` — чіп гілки в хедері.
- `src/editor/git/CommitModal.tsx` — вибірковий коміт + Conventional Commits.
- `src/editor/git/GitHubConnectModal.tsx` — діагностика `git`/`gh ≥ 2.40`, device-code auth (`XXXX-XXXX`), вибір акаунта, створення/підключення репо.
- `src/editor/git/MergeConflictModal.tsx` — 3-way конфлікт-модалка.
- `src/editor/dashboard/WorkspaceSyncBar.tsx` — **Sync All Projects** + **Clone from GitHub** у `SelfHostDashboard.tsx`.

> **Обов’язкова вимога до всіх файлів у `src/`:** жодного `console.log`/`console.error` — тільки `trace.action` / `trace.error` із `@/shared/debug-trace`.

---

## Покроковий план реалізації

### Фаза 1: Чисті тести, Атомарний запис і Попапкове сховище (Tasks 1–6)

#### Task 1: Ізоляція **всіх** серверних тестів і захист `data/projects/`
**Files:**
- Modify: `server/storage.ts:56-85`, `server/api-plugin.test.ts:1-165`, `server/local-server.test.ts:285-570`, `server/mcp-bridge.test.ts:58-70`
- Test: `server/storage.test.ts`

- [ ] **Step 1:** Ізолювати `server/api-plugin.test.ts` у `os.tmpdir()` (`revyme-api-plugin-test-*`) через `beforeEach` / `afterEach` (`delete process.env.REVYME_DATA_DIR` + `fs.rmSync`).
- [ ] **Step 2:** Ізолювати верхній `describe('McpBridge')` у `server/mcp-bridge.test.ts` (щоб тест `GET /api/projects` на рядку 529 теж працював у temp `REVYME_DATA_DIR`).
- [ ] **Step 3:** У `server/local-server.test.ts` замінити всі 6 `process.env.REVYME_DATA_DIR = prevEnv` на `if (prevEnv === undefined) delete process.env.REVYME_DATA_DIR; else process.env.REVYME_DATA_DIR = prevEnv;` та видалити папку `undefined/` з кореня репозиторію.
- [ ] **Step 4:** Додати Vitest runtime-guard у `getDataDirs()` (`server/storage.ts`): якщо `!customRoot && !process.env.REVYME_DATA_DIR && process.env.VITEST === 'true' && process.env.REVYME_ALLOW_REAL_DATA_IN_TEST !== '1'` → кидати `Error('REFUSING_UNISOLATED_TEST_DATA_DIR')`.
- [ ] **Step 5:** Додати тест на guard у `server/storage.test.ts`, прогнати **всі** серверні та CLI/automation тести:
  Run: `npx vitest run server/ packages/automation-core/ packages/cli/`
  Expected: PASS; 0 нових файлів у `data/` або `undefined/`.
- [ ] **Step 6:** Commit: `fix(tests): isolate all server tests and guard data/ against Vitest pollution`.

#### Task 2: Windows `replaceRetry` у `server/fs-atomic.ts` + ротація `_meta/history.json`
**Files:**
- Modify: `server/fs-atomic.ts`, `packages/automation-core/src/plan-history.ts`
- Test: `server/fs-atomic.test.ts`, `packages/automation-core/test/`

- [ ] **Step 1:** Написати тест на ретраї `EPERM`/`EBUSY` у `server/fs-atomic.test.ts` і реалізувати `renameWithRetrySync` (`[20, 40, 80, 160, 320]` мс через `Atomics.wait`) + `sha256Bytes` у `server/fs-atomic.ts`.
- [ ] **Step 2:** У `packages/automation-core/src/plan-history.ts` обмежити `undoStack` / `redoStack` до `MAX_MCP_HISTORY_ENTRIES = 25`, щоб `_meta/history.json` не роздувався до 15+ МБ.
- [ ] **Step 3:** Прогнати тести й закомітити.

#### Task 3: Ядро попапкового сховища (`server/folder-storage.ts`) + інтеграція в `server/storage.ts`
**Files:**
- Create: `server/folder-storage.ts`, `server/folder-storage.test.ts`
- Modify: `server/storage.ts`

- [ ] **Step 1:** Написати failing тести в `server/folder-storage.test.ts`:
  - round-trip `writeFolderProject` ↔ `readFolderProject`;
  - `revision` і `updatedAt` зберігаються у `.revyme/local/state.json`, а **не** у відстежуваному `.revyme/project.json`;
  - `_meta/history.json` і `_meta/agent-chats.json` фізично пишуться у `.revyme/local/`, а при читанні повертаються у `data.files`;
  - SHA-256 diff-запис не чіпає `mtimeMs` незмінених файлів;
  - `expectedBranch` mismatch кидає `BRANCH_MISMATCH` (409);
  - Path traversal guard (`../`, `.git/`, `.revyme/`);
  - `getUploadFilePath(filename)` знаходить `thumbnail-<id>.*` та асети в `data/projects/*/public/uploads/` **без** `?projectId=`;
  - Папки дашборду читаються/пишуться пофайлово в `.revyme-workspace/folders/<folderId>.json` (з авто-підхопленням legacy `data/folders.json`).
- [ ] **Step 2:** Реалізувати `server/folder-storage.ts` та інтегрувати в `server/storage.ts`.
- [ ] **Step 3:** Прогнати `npx vitest run server/folder-storage.test.ts server/storage.test.ts server/api-plugin.test.ts` і закомітити.

#### Task 4: Сумісність MCP v2 — оновлення `LocalProjectRepository` (`server/automation/project-repository.ts`)
**Files:**
- Modify: `server/automation/project-repository.ts`
- Test: `server/automation/automation.test.ts`

- [ ] **Step 1:** Додати тести в `server/automation/automation.test.ts` на `LocalProjectRepository` поверх folder-backed проєкту (`getSnapshot`, `applyPlan`, CAS `REVISION_CONFLICT`, `receipts` у `.revyme/local/receipts.json`, `assets.upload` у `public/uploads/`, `project.duplicate`).
- [ ] **Step 2:** Перевести `LocalProjectRepository` на `folder-storage.ts` із per-project файловим локом `.revyme/local/.lock-commit`.
- [ ] **Step 3:** Прогнати `npx vitest run server/automation/ packages/automation-core/ packages/cli/` і закомітити.

#### Task 5: Пофайловий запис (`PATCH /api/projects/:id/files`), точні роути API, `local-server.ts`, `local-backend.ts` та `project-watcher.ts`
**Files:**
- Create: `server/project-watcher.ts`, `server/project-watcher.test.ts`
- Modify: `server/api-plugin.ts`, `server/local-server.ts`, `server/mcp-bridge.ts`, `src/backend/local-backend.ts`, `src/ai/mcp/bridge-client.ts`

- [ ] **Step 1:** У `server/api-plugin.ts` виправити regex роутів `/api/projects/:id` (додати строгий кінець `(?:\?.*)?$`), додати `PATCH /api/projects/:id/files` (підтримка `expectedBranch` → `409 BRANCH_MISMATCH`) і викликати `watcher.unwatch(id)` перед видаленням проєкту.
- [ ] **Step 2:** У `src/backend/local-backend.ts` додати інкрементальний `PATCH` (з передачею `expectedBranch` і `baseRevision`), коректну синхронізацію `localStorage` після Git/SSE оновлень (`markLocalProjectSynced` + очищення `revyme-project-recovery-*`), щоб кеш ніколи не перетирав актуальні файли на диску.
- [ ] **Step 3:** Оновити `server/local-server.ts` (`syncUploads`) для читання медіа з `data/projects/{id}/public/uploads/`.
- [ ] **Step 4:** Реалізувати `server/project-watcher.ts` (`fs.watch` + SHA-256 `echoes()`, ігнорує `.git/` і `.revyme/local/`, інкрементує `state.json` `revision` на зовнішні правки і шле SSE `projectSnapshotChanged`).
- [ ] **Step 5:** Прогнати тести і закомітити.

#### Task 6: Скрипт очищення 66 тестових заглушок і міграції проєктів у папки + `git init`
**Files:**
- Create: `scripts/migrate-projects-to-folders.ts`
- Modify: `docs/audits/build-modes.prepare.test.ts`, `docs/audits/portfolio-project.repro.test.ts`, `src/editor/dashboard/SelfHostDashboard.tsx` (прибрати тимчасовий фільтр `!p.id.startsWith('test-')` після очищення)

- [ ] **Step 1:** Реалізувати `scripts/migrate-projects-to-folders.ts` (`--dry-run` за замовчуванням, `--apply` для виконання):
  - Робить повний бекап у `data/_backup-pre-folder-migration-<timestamp>/`;
  - Видаляє 66 тестових заглушок + `data/versions/test-*` + тестові файли в `data/uploads/`;
  - Мігрує 9 реальних проєктів/recovery у `data/projects/<id>/` + переносить їхні медіа й `thumbnail-<id>.*` у `public/uploads/`;
  - Запускає `git init -b main`, створює `.gitignore` / `.gitattributes`, робить початковий коміт `main`, і **переносить існуючі `revyme-v2` гілки** (напр. `navbar` у `Portfolio v2`) у справжні Git-гілки з окремими комітами;
  - Реєструє проєкти й папки у `.revyme-workspace/{projects,folders}/`;
  - Перевіряє 100% SHA-256 паритет кожного файлу до переміщення старого `.json` в архів бекапу.
- [ ] **Step 2:** Оновити 2 аудит-тести (`docs/audits/*.repro/prepare.test.ts`) на `getProject('proj-1791960645579-j02nu7')`.
- [ ] **Step 3:** Запустити `--dry-run`, узгодити список із користувачем, виконати `--apply`, перевірити кожен проєкт у браузері Revyme.

---

### Фаза 2: Stacki-Grade Git & GitHub Engine (Tasks 7–11)

#### Task 7: Детектор залежностей (`git` + `gh ≥ 2.40.0`), Per-Project Git Mutex, GitHub Device-Code Auth & Multi-Account Pinning
**Files:**
- Create: `server/git/git-tools.ts`, `server/git/git-tools.test.ts`
- Create: `server/git/github-auth.ts`, `server/git/github-auth.test.ts`

- [ ] **Step 1:** Написати тести + реалізувати `git-tools.ts`: `resolveRealGitPath()`, `resolveGhPath()`, `checkGitEnvironment()`, `setGitIdentity()`, `withProjectGitLock(projectId, fn)` (серіалізує всі Git-операції проєкту проти `.git/index.lock`), `runGit()` (`-c core.longpaths=true`, `--literal-pathspecs`).
- [ ] **Step 2:** Написати тести + реалізувати `github-auth.ts`: `listGitHubAccounts()`, `GitHubAuthSessionManager` (`gh auth login --hostname github.com --web --git-protocol https --skip-ssh-key`, `stdin.end()`, `GH_PROMPT_DISABLED=1`, парсинг `XXXX-XXXX`, cancel, таймаути 30с/5хв), `buildGitHubChildEnv()` (`gh auth token --user` + `GIT_CONFIG_COUNT=3`).
- [ ] **Step 3:** Прогнати `npx vitest run server/git/git-tools.test.ts server/git/github-auth.test.ts` і закомітити.

#### Task 8: Віддалене створення, список, підключення та клонування GitHub-репозиторіїв
**Files:**
- Create: `server/git/github-repos.ts`, `server/git/github-repos.test.ts`

- [ ] **Step 1:** Написати тести на bare repo fixture + реалізувати `listGitHubRepositories`, `listGitHubOwners`, `createAndPublishGitHubRepo` (`gh repo create --private|--public`), `connectExistingGitHubRepo`, `cloneGitHubRepoAsProject` (hardened `git clone` із `http.https://github.com/.extraheader`, `core.fsmonitor=false`, `--no-recurse-submodules`, `GIT_ALLOW_PROTOCOL=https:ssh`).
- [ ] **Step 2:** Прогнати `npx vitest run server/git/github-repos.test.ts` і закомітити.

#### Task 9: Branch Parking, Вибірковий Коміт, Гілки, Push/Pull та Abort-Before-Review 3-Way Конфлікти
**Files:**
- Create: `server/git/git-parking.ts`, `server/git/git-parking.test.ts`
- Create: `server/git/git-operations.ts`, `server/git/git-operations.test.ts`
- Create: `server/git/git-conflicts.ts`, `server/git/git-conflicts.test.ts`
- Modify: `server/automation/project-repository.ts` (MCP `branch.*` → реальні Git-гілки)

- [ ] **Step 1:** Інтеграційні тести + реалізація Branch Parking (`revyme:park:<branch>`), `switchGitBranch` (з `watcher.unwatch`/`rewatch`), `createGitBranch`, `deleteGitBranch`, `commitProjectFiles` (`--literal-pathspecs` + `--pathspec-from-file`), `checkIncomingCommits`, `pushProjectBranch` (`REMOTE_AHEAD` check), `pullProjectBranch` / `mergeGitBranch` (з `-c merge.conflictStyle=diff3` і **негайним `git merge --abort`** при конфлікті).
- [ ] **Step 2:** Зв’язати MCP `branch.*` у `LocalProjectRepository` з реальним Git, прогнати `npx vitest run server/git/ server/automation/` і закомітити.

#### Task 10: Історія змін на базі `git log` + неруйнівний Time Travel
**Files:**
- Create: `server/git/git-history.ts`, `server/git/git-history.test.ts`

- [ ] **Step 1:** Тести + реалізація `getProjectGitHistory`, `getCommitDiff`, `restoreFileFromCommit`, `restoreProjectFromCommit` (`parkBranch` + `read-tree -u --reset <sha>`).
- [ ] **Step 2:** Прогнати `npx vitest run server/git/git-history.test.ts` і закомітити.

#### Task 11: Multi-PC Реєстр проєктів (`revyme-workspace`) + HTTP API маршрути
**Files:**
- Create: `server/git/workspace-registry.ts`, `server/git/workspace-registry.test.ts`
- Modify: `server/api-plugin.ts`

- [ ] **Step 1:** Тести 2-ПК сценарію (створення різних проєктів офлайн на ПК 1 і ПК 2 → 0 конфліктів у `.revyme-workspace/projects/<id>.json`; `PC2` клонує відсутні сайти з медіа, гілками, історією й папками дашборду; якщо в одного проєкту при pull виник конфлікт — інші проєкти синхронізуються без перешкод).
- [ ] **Step 2:** Реалізувати `workspace-registry.ts` (перед `pull` кожного проєкту використовує `parkBranch` → `pull` → `unparkBranch`) та зареєструвати `/api/github/*`, `/api/projects/:id/git/*` і `/api/workspace/sync/*` у `server/api-plugin.ts`.
- [ ] **Step 3:** Прогнати `npx vitest run server/git/ server/api-plugin.test.ts` і закомітити.

---

### Фаза 3: UI у білдері Revyme (Tasks 12–13)

#### Task 12: `git-client.ts`, Git Chip у хедері, Модалки Коміту / GitHub Auth / 3-Way Конфліктів + `BranchesPanel` / `HistoryDropdown`
**Files:**
- Create: `src/backend/git-client.ts`, `src/editor/git/GitChip.tsx`, `src/editor/git/CommitModal.tsx`, `src/editor/git/GitHubConnectModal.tsx`, `src/editor/git/MergeConflictModal.tsx`
- Modify: `src/editor/header/RightHeader.tsx`, `src/editor/header/HistoryDropdown.tsx`, `src/editor/left-toolbar/panels/BranchesPanel.tsx`, `packages/editor-i18n/src/locales/{en,uk}.json`

- [ ] **Step 1:** Реалізувати `src/backend/git-client.ts` (без `console.*`, з `trace`) та UI-модалки (`GitHubConnectModal` з діагностикою `git`/`gh ≥ 2.40` і device-code `XXXX-XXXX`, `CommitModal`, `MergeConflictModal`).
- [ ] **Step 2:** Додати `GitChip.tsx` у `RightHeader.tsx`, перевести `BranchesPanel.tsx` у локальному folder+git режимі на реальні Git-гілки (після `flushNow()` + `flushSave()`, з повним `reinitializeFromProjectData()` + очищенням `localStorage` кешу після перемикання), і додати `Git Commits` вкладку в `HistoryDropdown.tsx`.
- [ ] **Step 3:** Оновити `en.json` і `uk.json`, прогнати `npm run check:imports && npm run check:strings && npx tsc --noEmit -p tsconfig.verify.json`.

#### Task 13: Панель `Sync All Projects` на дашборді (`SelfHostDashboard.tsx`) + Фінальна верифікація
**Files:**
- Create: `src/editor/dashboard/WorkspaceSyncBar.tsx`
- Modify: `src/editor/dashboard/SelfHostDashboard.tsx`, `packages/editor-i18n/src/locales/{en,uk}.json`

- [ ] **Step 1:** Реалізувати `WorkspaceSyncBar.tsx` (**Connect GitHub Sync**, **Pull All Updates**, **Push All Changes**, **Clone Project from GitHub**, батч-створення приватних репо для неприв’язаних проєктів, виклик `MergeConflictModal` при конфліктах) та вбудувати в `SelfHostDashboard.tsx`.
- [ ] **Step 2:** Прогнати повний гейт репозиторію:
  Run: `npm run verify`
  Expected: `tsc`, `check:imports`, `check:scratch`, `check:strings`, `lint:ratchet`, `test:run`, `build:all` — 100% PASS, 0 файлів у `data/` чи `undefined/`.

---

## Acceptance Checklist (перевірка готовності)

- [ ] `npx vitest run server/` проходить 100% і залишає **0 нових файлів** у `data/` та `undefined/`.
- [ ] 66 тестових заглушок видалено; 9 реальних проєктів/recovery перенесено в `data/projects/<id>/` із `.git/`, медіа у `public/uploads/`, 100% SHA-256 паритетом, а гілка `navbar` у `Portfolio v2` стала справжньою Git-гілкою.
- [ ] Автозбереження в браузері **не змінює** `.revyme/project.json` (не створює фейкових конфліктів на `revision` / `updatedAt` між ПК).
- [ ] Два ПК можуть одночасно створювати різні проєкти та папки дашборду офлайн і синхронізуватися без жодного merge-конфлікту в реєстрі.
- [ ] У білдері працює перевірка `git` / `gh ≥ 2.40`, in-app авторизація на GitHub по device code `XXXX-XXXX`, вибір акаунта без зміни глобального Git config та створення нового приватного репо на GitHub.
- [ ] У проєкті працюють створення/перемикання гілок із Branch Parking, вибірковий коміт (включно з `[slug]` файлами), Push, Pull, 3-way конфлікт-модалка без маркерів `<<<<<<<` на диску та `git log` історія з відновленням.
- [ ] Усі 280+ MCP v2 інструментів працюють без регресій поверх папок і реальних Git-гілок, а `_meta/history.json` обмежений 25 кроками у gitignored `.revyme/local/`.
- [ ] `npm run verify` проходить повністю без помилок.
