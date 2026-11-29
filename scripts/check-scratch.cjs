// scripts/check-scratch.cjs
// Fails if tracked git files match scratch/debug artifact patterns.
//
// Usage:
//   node scripts/check-scratch.cjs                  # Inspect `git ls-files`
//   node scripts/check-scratch.cjs --files a b ...  # Test against explicit file list
//   node scripts/check-scratch.cjs --stdin          # Test against newline-delimited stdin

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SCRATCH_PATTERNS = [
  /^debug-/,
  /^debug_output\//,
  /^undefined(\/|$)/,
  /^\.scratch(\/|$)/,
  /^scratch(\/|$)/,
  /\.tmp\./,
];

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function findScratchMatches(filePaths) {
  const matches = [];
  for (const rawPath of filePaths) {
    const filePath = toPosix(rawPath).trim();
    if (!filePath) continue;
    for (const pattern of SCRATCH_PATTERNS) {
      if (pattern.test(filePath)) {
        matches.push({ filePath, pattern: pattern.toString() });
        break;
      }
    }
  }
  return matches;
}

function getTrackedGitFiles(rootDir) {
  const stdout = execFileSync('git', ['ls-files', '-z'], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
  });
  return stdout.split('\0').filter(Boolean);
}

function parseArgs(argv) {
  const opts = {
    rootDir: path.resolve(__dirname, '..'),
    files: null,
    useStdin: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) {
      opts.rootDir = path.resolve(argv[++i]);
    } else if (arg === '--stdin') {
      opts.useStdin = true;
    } else if (arg === '--files') {
      const rest = argv.slice(i + 1);
      if (rest.length === 1 && rest[0] === '-') {
        opts.useStdin = true;
      } else {
        opts.files = rest;
      }
      break;
    }
  }

  return opts;
}

function runCheckScratch(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  let filesToCheck;

  if (opts.useStdin) {
    const raw = fs.readFileSync(0, 'utf8');
    filesToCheck = raw.split(/\r?\n/).filter(Boolean);
  } else if (opts.files !== null) {
    filesToCheck = opts.files;
  } else {
    filesToCheck = getTrackedGitFiles(opts.rootDir);
  }

  const matches = findScratchMatches(filesToCheck);
  if (matches.length > 0) {
    console.error(`[check-scratch] FAIL: Found ${matches.length} tracked scratch artifact(s):`);
    for (const m of matches) {
      console.error(`  - ${m.filePath} (matched ${m.pattern})`);
    }
    return 1;
  }

  console.log(`[check-scratch] PASS: ${filesToCheck.length} tracked file(s) checked, 0 scratch artifacts.`);
  return 0;
}

if (require.main === module) {
  process.exit(runCheckScratch());
}

module.exports = {
  SCRATCH_PATTERNS,
  findScratchMatches,
  getTrackedGitFiles,
  runCheckScratch,
};
