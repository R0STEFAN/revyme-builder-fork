// scripts/check-strings.cjs
// Verifies 100% key parity and {placeholder} parity between
// packages/editor-i18n/src/locales/en.json and uk.json.

const fs = require('node:fs');
const path = require('node:path');

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

function extractPlaceholders(template) {
  const names = new Set();
  if (typeof template !== 'string') return names;
  let match;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((match = PLACEHOLDER_RE.exec(template)) !== null) {
    names.add(match[1]);
  }
  return names;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkLocales(enCatalog, ukCatalog) {
  const errors = [];

  if (!isPlainObject(enCatalog)) {
    errors.push('en.json must be a flat JSON object.');
    return errors;
  }
  if (!isPlainObject(ukCatalog)) {
    errors.push('uk.json must be a flat JSON object.');
    return errors;
  }

  const enKeys = Object.keys(enCatalog).sort();
  const ukKeys = Object.keys(ukCatalog).sort();
  const enSet = new Set(enKeys);
  const ukSet = new Set(ukKeys);

  for (const key of enKeys) {
    if (!ukSet.has(key)) {
      errors.push(`Missing key in uk.json: "${key}"`);
      continue;
    }
    if (typeof enCatalog[key] !== 'string') {
      errors.push(`Non-string value in en.json for key "${key}"`);
      continue;
    }
    if (typeof ukCatalog[key] !== 'string') {
      errors.push(`Non-string value in uk.json for key "${key}"`);
      continue;
    }

    const enPlaceholders = extractPlaceholders(enCatalog[key]);
    const ukPlaceholders = extractPlaceholders(ukCatalog[key]);

    for (const ph of enPlaceholders) {
      if (!ukPlaceholders.has(ph)) {
        errors.push(`Key "${key}": placeholder {${ph}} present in en.json is missing from uk.json`);
      }
    }
    for (const ph of ukPlaceholders) {
      if (!enPlaceholders.has(ph)) {
        errors.push(`Key "${key}": extra placeholder {${ph}} in uk.json not present in en.json`);
      }
    }
  }

  for (const key of ukKeys) {
    if (!enSet.has(key)) {
      errors.push(`Extra key in uk.json not present in en.json: "${key}"`);
    }
  }

  return errors;
}

function checkLocaleFiles(enPath, ukPath) {
  let enCatalog;
  let ukCatalog;
  try {
    enCatalog = JSON.parse(fs.readFileSync(enPath, 'utf8'));
  } catch (err) {
    return [`Failed to read/parse ${enPath}: ${err.message}`];
  }
  try {
    ukCatalog = JSON.parse(fs.readFileSync(ukPath, 'utf8'));
  } catch (err) {
    return [`Failed to read/parse ${ukPath}: ${err.message}`];
  }
  return checkLocales(enCatalog, ukCatalog);
}

function parseCliArgs(argv) {
  const rootDir = path.resolve(__dirname, '..');
  let enPath = path.join(rootDir, 'packages/editor-i18n/src/locales/en.json');
  let ukPath = path.join(rootDir, 'packages/editor-i18n/src/locales/uk.json');

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--en' && argv[i + 1]) {
      enPath = path.resolve(argv[++i]);
    } else if (argv[i] === '--uk' && argv[i + 1]) {
      ukPath = path.resolve(argv[++i]);
    }
  }
  return { enPath, ukPath };
}

if (require.main === module) {
  const { enPath, ukPath } = parseCliArgs(process.argv.slice(2));
  const errors = checkLocaleFiles(enPath, ukPath);
  if (errors.length > 0) {
    console.error(`[check-strings] Found ${errors.length} localization parity error(s):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  const keyCount = Object.keys(JSON.parse(fs.readFileSync(enPath, 'utf8'))).length;
  console.log(`[check-strings] OK: ${keyCount} keys and placeholders match between en.json and uk.json.`);
}

module.exports = {
  checkLocales,
  checkLocaleFiles,
  extractPlaceholders,
};
