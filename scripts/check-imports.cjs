// scripts/check-imports.cjs
// Ratcheting architectural boundary checker for src/:
// 1) Enforces unidirectional layer imports across LAYERS (from lower -> higher is forbidden).
// 2) Enforces token boundaries:
//    - DOM layout boundary: getBoundingClientRect / getComputedStyle outside canvas-sandbox/ & preview-sandbox/
//    - Build artifact isolation: data/builds or .ephemeral-builds string literals in src/
//    - Bare console.(log|warn|error|info|debug) calls outside src/shared/debug-trace.ts
//
// Usage:
//   node scripts/check-imports.cjs                   # Verify against frozen baseline
//   node scripts/check-imports.cjs --update-baseline # Regenerate baseline from current src/
//   node scripts/check-imports.cjs --prune-baseline  # Remove resolved entries only (never adds), still fails on new violations

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const LAYERS = [
  'shared',
  'code',
  'canvas-sandbox',
  'canvas',
  'preview-sandbox',
  'preview',
  'plugins',
  'design-system',
  'svg-editor',
  'backend',
  'cloud',
  'ai',
  'editor',
  'dev',
  'entries',
];

const LAYER_INDEX = new Map(LAYERS.map((layer, idx) => [layer, idx]));

const ASSET_EXTENSIONS = new Set([
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.json',
  '.html',
  '.txt',
  '.wasm',
  '.mp4',
  '.webm',
  '.mp3',
  '.wav',
]);

const CONSOLE_METHODS = new Set(['log', 'warn', 'error', 'info', 'debug']);

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isNonTestSrcFile(fileName) {
  if (!/\.(ts|tsx)$/.test(fileName)) return false;
  if (fileName.endsWith('.d.ts')) return false;
  if (/\.(test|spec)\.[^.]+$/.test(fileName)) return false;
  return true;
}

function walkSrcFiles(srcDir, rootDir) {
  if (!fs.existsSync(srcDir)) return [];
  const results = [];
  const stack = [srcDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && isNonTestSrcFile(entry.name)) {
        results.push(toPosix(path.relative(rootDir, fullPath)));
      }
    }
  }
  results.sort(compareAscii);
  return results;
}

function classifySourceFile(fileRel) {
  const norm = toPosix(fileRel);
  const parts = norm.split('/');
  if (parts[0] !== 'src') return null;
  if (parts.length === 2) return 'entries';
  if (parts[1] === 'styles') return 'shared';
  return LAYER_INDEX.has(parts[1]) ? parts[1] : null;
}

function isAssetImport(specifier) {
  const clean = specifier.split(/[?#]/)[0];
  const ext = path.posix.extname(clean).toLowerCase();
  return ASSET_EXTENSIONS.has(ext);
}

function normalizeTargetPath(targetRel) {
  let clean = toPosix(targetRel);
  clean = clean.replace(/\.(tsx?|mts|cts)$/, '');
  clean = clean.replace(/\/index$/, '');
  return clean;
}

function resolveImportTarget(specifier, fromFileRel, rootDir) {
  if (!specifier || isAssetImport(specifier)) return null;
  const cleanSpec = specifier.split(/[?#]/)[0];

  let targetRel = null;
  if (cleanSpec.startsWith('@/')) {
    targetRel = path.posix.normalize('src/' + cleanSpec.slice(2));
  } else if (cleanSpec.startsWith('./') || cleanSpec.startsWith('../')) {
    targetRel = path.posix.normalize(path.posix.join(path.posix.dirname(fromFileRel), cleanSpec));
  } else {
    return null;
  }

  if (!targetRel.startsWith('src/')) return null;
  const parts = targetRel.split('/');
  if (parts.length < 2) return null;

  let toLayer = null;
  if (parts.length === 2) {
    const seg = parts[1];
    if (/\.(tsx?|mts|cts)$/.test(seg)) {
      toLayer = 'entries';
    } else if (seg === 'styles') {
      toLayer = 'shared';
    } else if (LAYER_INDEX.has(seg)) {
      const asFileTs = path.join(rootDir, 'src', `${seg}.ts`);
      const asFileTsx = path.join(rootDir, 'src', `${seg}.tsx`);
      if (fs.existsSync(asFileTs) || fs.existsSync(asFileTsx)) {
        toLayer = 'entries';
      } else {
        toLayer = seg;
      }
    } else {
      toLayer = 'entries';
    }
  } else {
    const dir = parts[1];
    if (dir === 'styles') {
      toLayer = 'shared';
    } else if (LAYER_INDEX.has(dir)) {
      toLayer = dir;
    } else {
      return null;
    }
  }

  return {
    toLayer,
    normalizedTarget: normalizeTargetPath(targetRel),
  };
}

function collectFileViolations(fileRel, rootDir) {
  const fullPath = path.join(rootDir, fileRel);
  const code = fs.readFileSync(fullPath, 'utf8');
  const scriptKind = fileRel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileRel, code, ts.ScriptTarget.Latest, false, scriptKind);

  const fromLayer = classifySourceFile(fileRel);
  const fromIdx = fromLayer ? LAYER_INDEX.get(fromLayer) : -1;

  const checkDom =
    !fileRel.startsWith('src/canvas-sandbox/') && !fileRel.startsWith('src/preview-sandbox/');
  const checkConsole = fileRel !== 'src/shared/debug-trace.ts';

  const counts = new Map();
  const details = new Map();

  function addViolation(key, line, message) {
    counts.set(key, (counts.get(key) || 0) + 1);
    if (!details.has(key)) details.set(key, []);
    details.get(key).push({ line, message });
  }

  function lineOf(node) {
    return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  }

  function recordSpecifier(specifier, node) {
    if (!fromLayer || fromIdx < 0) return;
    const resolved = resolveImportTarget(specifier, fileRel, rootDir);
    if (!resolved) return;
    const toIdx = LAYER_INDEX.get(resolved.toLayer);
    if (toIdx !== undefined && fromIdx < toIdx) {
      const key = `import|${fileRel}|${fromLayer}->${resolved.toLayer}|${resolved.normalizedTarget}`;
      addViolation(
        key,
        lineOf(node),
        `upward import (${fromLayer} -> ${resolved.toLayer}): "${specifier}"`,
      );
    }
  }

  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      recordSpecifier(node.moduleSpecifier.text, node);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      recordSpecifier(node.moduleReference.expression.text, node);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      recordSpecifier(node.argument.literal.text, node);
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(expr) && expr.text === 'require'))
      ) {
        recordSpecifier(node.arguments[0].text, node);
      }

      if (checkDom) {
        if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'getBoundingClientRect') {
          addViolation(
            `dom-layout|${fileRel}`,
            lineOf(node),
            `DOM layout call .getBoundingClientRect() outside sandbox`,
          );
        } else if (
          (ts.isIdentifier(expr) && expr.text === 'getComputedStyle') ||
          (ts.isPropertyAccessExpression(expr) && expr.name.text === 'getComputedStyle')
        ) {
          addViolation(
            `dom-layout|${fileRel}`,
            lineOf(node),
            `DOM layout call getComputedStyle() outside sandbox`,
          );
        }
      }

      if (checkConsole && ts.isPropertyAccessExpression(expr) && CONSOLE_METHODS.has(expr.name.text)) {
        const obj = expr.expression;
        const isConsole =
          (ts.isIdentifier(obj) && obj.text === 'console') ||
          (ts.isPropertyAccessExpression(obj) && obj.name.text === 'console');
        if (isConsole) {
          addViolation(
            `console-call|${fileRel}`,
            lineOf(node),
            `bare console.${expr.name.text}() call outside src/shared/debug-trace.ts`,
          );
        }
      }
    } else if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      if (
        node.text.includes('data/builds') ||
        node.text.includes('data\\builds') ||
        node.text.includes('.ephemeral-builds')
      ) {
        addViolation(
          `build-artifact|${fileRel}`,
          lineOf(node),
          `build artifact path literal ("data/builds" / ".ephemeral-builds") in src/`,
        );
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { counts, details };
}

function scanProject(rootDir) {
  const srcDir = path.join(rootDir, 'src');
  const files = walkSrcFiles(srcDir, rootDir);
  const allCounts = new Map();
  const allDetails = new Map();

  for (const fileRel of files) {
    const { counts, details } = collectFileViolations(fileRel, rootDir);
    for (const [k, v] of counts.entries()) {
      allCounts.set(k, (allCounts.get(k) || 0) + v);
    }
    for (const [k, list] of details.entries()) {
      if (!allDetails.has(k)) allDetails.set(k, []);
      allDetails.get(k).push(...list);
    }
  }

  return { filesScanned: files.length, counts: allCounts, details: allDetails };
}

function readBaseline(baselinePath) {
  const map = new Map();
  if (!fs.existsSync(baselinePath)) return { exists: false, entries: map };
  const raw = fs.readFileSync(baselinePath, 'utf8');
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.lastIndexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx);
    const count = Number(line.slice(eqIdx + 1));
    if (!Number.isFinite(count) || count < 0) continue;
    map.set(key, count);
  }
  return { exists: true, entries: map };
}

function writeBaseline(baselinePath, entriesMap) {
  const header = [
    '# Ratcheting baseline for scripts/check-imports.cjs',
    '# Do not manually add entries. Remove resolved violations with:',
    '#   node scripts/check-imports.cjs --prune-baseline',
    '# Format: <kind>|<file>[|<layer-edge>|<target>]=<count>',
    '',
  ];
  const sortedKeys = Array.from(entriesMap.keys()).sort(compareAscii);
  const lines = sortedKeys.map((k) => `${k}=${entriesMap.get(k)}`);
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, [...header, ...lines, ''].join('\n'), 'utf8');
}

function pruneBaselineMap(baselineMap, currentMap) {
  const pruned = new Map();
  let removedEntries = 0;
  let reducedCounts = 0;

  for (const [key, baseCount] of baselineMap.entries()) {
    const currentCount = currentMap.get(key) || 0;
    if (currentCount <= 0) {
      removedEntries++;
      continue;
    }
    if (currentCount < baseCount) {
      reducedCounts += baseCount - currentCount;
    }
    pruned.set(key, Math.min(baseCount, currentCount));
  }

  return { pruned, removedEntries, reducedCounts };
}

function parseArgs(argv) {
  const rootDefault = path.resolve(__dirname, '..');
  const opts = {
    updateBaseline: false,
    pruneBaseline: false,
    rootDir: rootDefault,
    baselinePath: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--update-baseline') opts.updateBaseline = true;
    else if (arg === '--prune-baseline') opts.pruneBaseline = true;
    else if (arg === '--root' && argv[i + 1]) opts.rootDir = path.resolve(argv[++i]);
    else if (arg === '--baseline' && argv[i + 1]) opts.baselinePath = path.resolve(argv[++i]);
  }

  if (!opts.baselinePath) {
    opts.baselinePath = path.join(opts.rootDir, 'scripts', 'check-imports.baseline.txt');
  }
  return opts;
}

function runCheckImports(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const { filesScanned, counts, details } = scanProject(opts.rootDir);

  if (opts.updateBaseline) {
    writeBaseline(opts.baselinePath, counts);
    const totalCount = Array.from(counts.values()).reduce((a, b) => a + b, 0);
    console.log(
      `[check-imports] Updated baseline (${counts.size} entries, ${totalCount} total occurrences across ${filesScanned} files) at ${path.relative(opts.rootDir, opts.baselinePath)}`,
    );
    return 0;
  }

  const baselineState = readBaseline(opts.baselinePath);
  let activeBaseline = baselineState.entries;

  if (opts.pruneBaseline) {
    const { pruned, removedEntries, reducedCounts } = pruneBaselineMap(activeBaseline, counts);
    writeBaseline(opts.baselinePath, pruned);
    activeBaseline = pruned;
    console.log(
      `[check-imports] Pruned baseline: removed ${removedEntries} resolved entries, tightened ${reducedCounts} count(s) (never added new entries).`,
    );
  }

  if (!baselineState.exists && !opts.pruneBaseline && counts.size > 0) {
    console.error(
      `[check-imports] FAIL: Baseline file missing at ${opts.baselinePath}. Run with --update-baseline first.`,
    );
    return 1;
  }

  const violations = [];
  let resolvedDelta = 0;

  const sortedCurrentKeys = Array.from(counts.keys()).sort(compareAscii);
  for (const key of sortedCurrentKeys) {
    const currentCount = counts.get(key) || 0;
    const baseCount = activeBaseline.get(key) || 0;
    if (currentCount > baseCount) {
      const sample = (details.get(key) || []).map((d) => `L${d.line}: ${d.message}`).slice(0, 3);
      violations.push({ key, currentCount, baseCount, sample });
    }
  }

  for (const [key, baseCount] of activeBaseline.entries()) {
    const currentCount = counts.get(key) || 0;
    if (currentCount < baseCount) {
      resolvedDelta += baseCount - currentCount;
    }
  }

  if (violations.length > 0) {
    console.error(
      `[check-imports] FAIL: ${violations.length} new or increased architectural violation(s) across ${filesScanned} files:`,
    );
    for (const v of violations) {
      console.error(`  - ${v.key} (actual=${v.currentCount}, baseline=${v.baseCount})`);
      for (const s of v.sample) {
        console.error(`      ${s}`);
      }
    }
    return 1;
  }

  const totalBaselined = Array.from(activeBaseline.values()).reduce((a, b) => a + b, 0);
  const totalCurrent = Array.from(counts.values()).reduce((a, b) => a + b, 0);
  console.log(
    `[check-imports] PASS: ${filesScanned} files checked (${totalCurrent} baselined occurrences <= ${totalBaselined} budget).`,
  );
  if (resolvedDelta > 0 && !opts.pruneBaseline) {
    console.log(
      `[check-imports] Note: ${resolvedDelta} baselined occurrence(s) have been resolved. Run "node scripts/check-imports.cjs --prune-baseline" to lock in the reduction.`,
    );
  }
  return 0;
}

if (require.main === module) {
  process.exit(runCheckImports());
}

module.exports = {
  LAYERS,
  classifySourceFile,
  resolveImportTarget,
  scanProject,
  pruneBaselineMap,
  runCheckImports,
};
