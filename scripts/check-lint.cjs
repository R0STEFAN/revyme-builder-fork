// scripts/check-lint.cjs
// Ratcheting ESLint error checker for src/:
// Runs ESLint JSON output and compares per-(filePath, ruleId) error counts (severity === 2)
// against scripts/check-lint.baseline.txt so pre-existing lint debt stays frozen while any
// newly introduced ESLint error fails immediately.
//
// Usage:
//   node scripts/check-lint.cjs                   # Verify against frozen baseline
//   node scripts/check-lint.cjs --update-baseline # Regenerate baseline from current src/
//   node scripts/check-lint.cjs --prune-baseline  # Remove resolved entries only (never adds), still fails on new errors

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function runEslintJson(rootDir, targetDir = 'src') {
  const localBin = path.join(
    rootDir,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'eslint.cmd' : 'eslint',
  );
  const cmd = fs.existsSync(localBin) ? localBin : 'npx';
  const args = fs.existsSync(localBin)
    ? [targetDir, '--format', 'json']
    : ['eslint', targetDir, '--format', 'json'];

  const res = spawnSync(cmd, args, {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
  });

  if (res.error) {
    throw new Error(`Failed to invoke eslint: ${res.error.message}`);
  }
  // ESLint exits 0 (clean) or 1 (lint issues found); exit 2+ is a fatal error.
  if (res.status !== 0 && res.status !== 1) {
    throw new Error(`ESLint exited with status ${res.status}:\n${res.stderr || res.stdout}`);
  }

  try {
    return JSON.parse(res.stdout);
  } catch (err) {
    throw new Error(
      `Failed to parse ESLint JSON output (${err.message}). stderr:\n${res.stderr}`,
    );
  }
}

function aggregateEslintErrors(eslintResults, rootDir) {
  const counts = new Map();
  const details = new Map();

  for (const fileResult of eslintResults) {
    const relPath = toPosix(path.relative(rootDir, fileResult.filePath));
    for (const msg of fileResult.messages || []) {
      if (msg.severity !== 2) continue;
      const ruleId = msg.ruleId || '<fatal>';
      const key = `${relPath}|${ruleId}`;
      counts.set(key, (counts.get(key) || 0) + 1);
      if (!details.has(key)) details.set(key, []);
      details.get(key).push({
        line: msg.line || 0,
        column: msg.column || 0,
        message: msg.message || '',
      });
    }
  }

  return { counts, details };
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
    '# Ratcheting ESLint error baseline for scripts/check-lint.cjs',
    '# Do not manually add entries. Remove resolved lint errors with:',
    '#   node scripts/check-lint.cjs --prune-baseline',
    '# Format: <filePath>|<ruleId>=<count>',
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
    targetDir: 'src',
    baselinePath: null,
    jsonFile: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--update-baseline') opts.updateBaseline = true;
    else if (arg === '--prune-baseline') opts.pruneBaseline = true;
    else if (arg === '--root' && argv[i + 1]) opts.rootDir = path.resolve(argv[++i]);
    else if (arg === '--target' && argv[i + 1]) opts.targetDir = argv[++i];
    else if (arg === '--baseline' && argv[i + 1]) opts.baselinePath = path.resolve(argv[++i]);
    else if (arg === '--json-file' && argv[i + 1]) opts.jsonFile = path.resolve(argv[++i]);
  }

  if (!opts.baselinePath) {
    opts.baselinePath = path.join(opts.rootDir, 'scripts', 'check-lint.baseline.txt');
  }
  return opts;
}

function runCheckLint(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const eslintResults = opts.jsonFile
    ? JSON.parse(fs.readFileSync(opts.jsonFile, 'utf8'))
    : runEslintJson(opts.rootDir, opts.targetDir);

  const { counts, details } = aggregateEslintErrors(eslintResults, opts.rootDir);

  if (opts.updateBaseline) {
    writeBaseline(opts.baselinePath, counts);
    const total = Array.from(counts.values()).reduce((a, b) => a + b, 0);
    console.log(
      `[check-lint] Updated baseline (${counts.size} entries, ${total} total ESLint errors) at ${path.relative(opts.rootDir, opts.baselinePath)}`,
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
      `[check-lint] Pruned baseline: removed ${removedEntries} resolved entries, tightened ${reducedCounts} count(s) (never added new entries).`,
    );
  }

  if (!baselineState.exists && !opts.pruneBaseline && counts.size > 0) {
    console.error(
      `[check-lint] FAIL: Baseline file missing at ${opts.baselinePath}. Run with --update-baseline first.`,
    );
    return 1;
  }

  const violations = [];
  let resolvedDelta = 0;

  for (const key of Array.from(counts.keys()).sort(compareAscii)) {
    const currentCount = counts.get(key) || 0;
    const baseCount = activeBaseline.get(key) || 0;
    if (currentCount > baseCount) {
      const sample = (details.get(key) || []).map(
        (d) => `L${d.line}:${d.column} ${d.message}`,
      );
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
      `[check-lint] FAIL: ${violations.length} new or increased ESLint error group(s):`,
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
    `[check-lint] PASS: ${eslintResults.length} file(s) linted (${totalCurrent} baselined ESLint errors <= ${totalBaselined} budget).`,
  );
  if (resolvedDelta > 0 && !opts.pruneBaseline) {
    console.log(
      `[check-lint] Note: ${resolvedDelta} baselined ESLint error(s) have been resolved. Run "node scripts/check-lint.cjs --prune-baseline" to lock in the reduction.`,
    );
  }
  return 0;
}

if (require.main === module) {
  process.exit(runCheckLint());
}

module.exports = {
  aggregateEslintErrors,
  pruneBaselineMap,
  runCheckLint,
};
