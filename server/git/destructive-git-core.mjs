import fs from 'node:fs';
import path from 'node:path';

const MAX_SYMLINK_DEPTH = 16;

const GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--attr-source',
]);

const GLOBAL_BOOLEAN_FLAGS = new Set([
  '--version',
  '--help',
  '-h',
  '--html-path',
  '--man-path',
  '--info-path',
  '-p',
  '--paginate',
  '-P',
  '--no-pager',
  '--no-replace-objects',
  '--bare',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--no-lazy-fetch',
  '--no-advice',
  '--exec-path',
]);

const GLOBAL_EQUALS_FLAGS = new Set([
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
  '--super-prefix',
  '--config-env',
  '--list-cmds',
  '--attr-source',
]);

const ALWAYS_BLOCKED_SUBCOMMANDS = new Set([
  'rebase',
  'filter-branch',
  'filter-repo',
]);

function hasNullByte(value) {
  return typeof value !== 'string' || value.includes('\0');
}

export function canonicalizePath(inputPath, depth = 0) {
  const resolved = path.resolve(inputPath);
  const suffixParts = [];
  let cursor = resolved;

  while (true) {
    let stat = null;
    try {
      stat = fs.lstatSync(cursor);
    } catch {
      stat = null;
    }

    if (stat) {
      if (stat.isSymbolicLink() && depth < MAX_SYMLINK_DEPTH) {
        try {
          const linkTarget = fs.readlinkSync(cursor);
          const resolvedTarget = path.resolve(path.dirname(cursor), linkTarget);
          const nextPath = suffixParts.length > 0
            ? path.join(resolvedTarget, ...suffixParts)
            : resolvedTarget;
          return canonicalizePath(nextPath, depth + 1);
        } catch {
          return suffixParts.length > 0 ? path.join(cursor, ...suffixParts) : cursor;
        }
      }

      let realBase = cursor;
      try {
        realBase = fs.realpathSync(cursor);
      } catch {
        realBase = cursor;
      }
      return suffixParts.length > 0 ? path.join(realBase, ...suffixParts) : realBase;
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    suffixParts.unshift(path.basename(cursor));
    cursor = parent;
  }

  return resolved;
}

export function isPathInsideRoot(targetPath, rootPath, allowEqual = false) {
  if (!targetPath || !rootPath || hasNullByte(targetPath) || hasNullByte(rootPath)) {
    return { ok: false, reason: 'Invalid empty or null-byte path' };
  }

  const resolvedRoot = canonicalizePath(rootPath);
  const resolvedTarget = canonicalizePath(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);

  const escapesParent =
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    path.isAbsolute(rel);

  if (escapesParent) {
    return {
      ok: false,
      reason: `Path "${resolvedTarget}" is outside allowedRoot "${resolvedRoot}"`,
    };
  }

  if (!allowEqual && (rel === '' || rel === '.')) {
    return {
      ok: false,
      reason: `Path "${resolvedTarget}" must be inside a subdirectory of allowedRoot "${resolvedRoot}"`,
    };
  }

  return { ok: true, resolvedTarget, resolvedRoot };
}

function validateConfigOverride(kv) {
  if (typeof kv !== 'string') {
    return { ok: false, reason: 'Invalid git -c config entry' };
  }
  const eqIdx = kv.indexOf('=');
  const key = (eqIdx === -1 ? kv : kv.slice(0, eqIdx)).trim().toLowerCase();
  const val = (eqIdx === -1 ? '' : kv.slice(eqIdx + 1)).trim();

  if (key === 'clean.requireforce' && val.toLowerCase() === 'false') {
    return { ok: false, reason: 'git -c clean.requireForce=false is blocked' };
  }
  if (key === 'core.hookspath' || key === 'core.fsmonitor' || key === 'uploadpack.packobjectshook') {
    return { ok: false, reason: `git -c ${key} override is blocked` };
  }
  if (key.startsWith('alias.') && val.startsWith('!')) {
    return { ok: false, reason: `Shell alias via git -c ${key} is blocked` };
  }
  return { ok: true };
}

function splitSubcommandArgs(subArgs) {
  const doubleDashIdx = subArgs.indexOf('--');
  const hasDoubleDash = doubleDashIdx !== -1;
  const flagSection = hasDoubleDash ? subArgs.slice(0, doubleDashIdx) : subArgs;
  const afterDoubleDash = hasDoubleDash ? subArgs.slice(doubleDashIdx + 1) : [];
  return { hasDoubleDash, flagSection, afterDoubleDash };
}

function hasShortFlag(flagSection, flagChar) {
  for (const arg of flagSection) {
    if (typeof arg === 'string' && arg.length >= 2 && arg[0] === '-' && arg[1] !== '-') {
      if (arg.slice(1).includes(flagChar)) {
        return true;
      }
    }
  }
  return false;
}

function hasLongFlag(flagSection, flagName) {
  const prefix = `${flagName}=`;
  return flagSection.some((arg) => arg === flagName || (typeof arg === 'string' && arg.startsWith(prefix)));
}

function getFlagValues(flagSection, longFlag, shortFlag) {
  const values = [];
  const prefix = `${longFlag}=`;
  for (let i = 0; i < flagSection.length; i++) {
    const arg = flagSection[i];
    if (arg === longFlag || (shortFlag && arg === shortFlag)) {
      if (i + 1 < flagSection.length) {
        values.push(flagSection[i + 1]);
        i += 1;
      } else {
        values.push('');
      }
    } else if (typeof arg === 'string' && arg.startsWith(prefix)) {
      values.push(arg.slice(prefix.length));
    } else if (shortFlag && typeof arg === 'string' && arg.startsWith(shortFlag) && arg.length > shortFlag.length) {
      values.push(arg.slice(shortFlag.length));
    }
  }
  return values;
}

function extractPositionalArgs(flagSection, valueTakingFlags = new Set()) {
  const positionals = [];
  for (let i = 0; i < flagSection.length; i++) {
    const arg = flagSection[i];
    if (typeof arg !== 'string') continue;
    if (arg.startsWith('-')) {
      if (valueTakingFlags.has(arg) && i + 1 < flagSection.length) {
        i += 1;
      }
      continue;
    }
    positionals.push(arg);
  }
  return positionals;
}

function validateCheckout(subArgs, effectiveCwd) {
  const { hasDoubleDash, flagSection } = splitSubcommandArgs(subArgs);

  if (hasDoubleDash) {
    return { ok: false, reason: 'git checkout with "--" is blocked (overwrites working tree files)' };
  }
  if (hasLongFlag(flagSection, '--force') || hasShortFlag(flagSection, 'f')) {
    return { ok: false, reason: 'git checkout --force / -f is blocked' };
  }
  if (hasLongFlag(flagSection, '--patch') || hasShortFlag(flagSection, 'p')) {
    return { ok: false, reason: 'git checkout --patch / -p is blocked' };
  }
  if (hasLongFlag(flagSection, '--merge') || hasShortFlag(flagSection, 'm')) {
    return { ok: false, reason: 'git checkout --merge / -m is blocked' };
  }
  if (hasLongFlag(flagSection, '--ours') || hasLongFlag(flagSection, '--theirs')) {
    return { ok: false, reason: 'git checkout --ours / --theirs is blocked' };
  }
  if (hasShortFlag(flagSection, 'B')) {
    return { ok: false, reason: 'git checkout -B is blocked (force-resets existing branch)' };
  }

  const creatingNewBranch = hasShortFlag(flagSection, 'b') || hasLongFlag(flagSection, '--orphan');
  const checkoutValueFlags = new Set(['-b', '-B', '--orphan', '--conflict', '-U', '--unified', '--pathspec-from-file']);
  const positionals = extractPositionalArgs(flagSection, checkoutValueFlags);

  for (const pos of positionals) {
    if (pos === '.' || pos === '..' || pos.startsWith('./') || pos.startsWith('../') || pos.startsWith('.\\') || pos.startsWith('..\\')) {
      return { ok: false, reason: `git checkout target "${pos}" is blocked` };
    }
  }

  if (!creatingNewBranch) {
    if (positionals.length > 1) {
      return { ok: false, reason: 'git checkout with pathspec/ref target is blocked' };
    }
    if (positionals.length === 1) {
      const candidatePath = path.resolve(effectiveCwd, positionals[0]);
      if (fs.existsSync(candidatePath)) {
        return {
          ok: false,
          reason: `git checkout "${positionals[0]}" matches an existing working tree path and would overwrite local edits`,
        };
      }
    }
  } else if (positionals.length > 1) {
    return { ok: false, reason: 'git checkout -b with extra pathspec arguments is blocked' };
  }

  return { ok: true };
}

function validateRestore(subArgs) {
  const { flagSection } = splitSubcommandArgs(subArgs);
  const hasStaged = hasLongFlag(flagSection, '--staged') || hasShortFlag(flagSection, 'S');
  const hasWorktree = hasLongFlag(flagSection, '--worktree') || hasShortFlag(flagSection, 'W');
  const hasDestructiveFlag =
    hasLongFlag(flagSection, '--patch') ||
    hasShortFlag(flagSection, 'p') ||
    hasLongFlag(flagSection, '--merge') ||
    hasShortFlag(flagSection, 'm') ||
    hasLongFlag(flagSection, '--ours') ||
    hasLongFlag(flagSection, '--theirs');

  if (hasWorktree || hasDestructiveFlag || !hasStaged) {
    return {
      ok: false,
      reason: 'git restore modifying the working tree is blocked (only --staged without --worktree is allowed)',
    };
  }
  return { ok: true };
}

function validatePush(subArgs) {
  const { flagSection, afterDoubleDash } = splitSubcommandArgs(subArgs);

  if (
    hasLongFlag(flagSection, '--force') ||
    hasLongFlag(flagSection, '--force-with-lease') ||
    hasLongFlag(flagSection, '--force-if-includes') ||
    hasLongFlag(flagSection, '--mirror') ||
    hasLongFlag(flagSection, '--delete') ||
    hasShortFlag(flagSection, 'f') ||
    hasShortFlag(flagSection, 'd')
  ) {
    return { ok: false, reason: 'git push with force/mirror/delete flags is blocked' };
  }

  const pushValueFlags = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo', '-C']);
  const positionals = [
    ...extractPositionalArgs(flagSection, pushValueFlags),
    ...afterDoubleDash,
  ];

  for (const arg of positionals) {
    if (typeof arg === 'string' && (arg.startsWith('+') || arg.startsWith(':'))) {
      return { ok: false, reason: `git push force/delete refspec "${arg}" is blocked` };
    }
  }

  return { ok: true };
}

function validateBranch(subArgs) {
  const { flagSection } = splitSubcommandArgs(subArgs);
  if (hasShortFlag(flagSection, 'D')) {
    return { ok: false, reason: 'git branch -D is blocked' };
  }
  if (hasLongFlag(flagSection, '--force') || hasShortFlag(flagSection, 'f')) {
    return { ok: false, reason: 'git branch --force / -f is blocked' };
  }
  return { ok: true };
}

function validateGc(subArgs) {
  const { flagSection } = splitSubcommandArgs(subArgs);
  const pruneValues = getFlagValues(flagSection, '--prune');
  for (const val of pruneValues) {
    const normalized = String(val).trim().toLowerCase();
    if (normalized === 'now' || normalized === 'all' || normalized.startsWith('0')) {
      return { ok: false, reason: `git gc --prune=${val} is blocked` };
    }
  }
  return { ok: true };
}

function validateConfig(subArgs, effectiveCwd, allowedRoot) {
  const { flagSection } = splitSubcommandArgs(subArgs);
  const isReadOnlyQuery =
    hasLongFlag(flagSection, '--list') ||
    hasShortFlag(flagSection, 'l') ||
    hasLongFlag(flagSection, '--get') ||
    hasLongFlag(flagSection, '--get-all') ||
    hasLongFlag(flagSection, '--get-regexp');

  if (!isReadOnlyQuery && (hasLongFlag(flagSection, '--global') || hasLongFlag(flagSection, '--system'))) {
    return { ok: false, reason: 'Modifying global or system git config is blocked' };
  }

  const fileTargets = getFlagValues(flagSection, '--file', '-f');
  for (const target of fileTargets) {
    if (!target) {
      return { ok: false, reason: 'git config --file requires a path inside allowedRoot' };
    }
    const check = isPathInsideRoot(path.resolve(effectiveCwd, target), allowedRoot, false);
    if (!check.ok) {
      return { ok: false, reason: `git config --file "${target}" escapes allowedRoot` };
    }
  }
  return { ok: true };
}

export function assertSafeGitEnv(env, allowedRoot) {
  if (!env || typeof env !== 'object') {
    return { ok: true };
  }

  const singlePathVars = [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
  ];

  for (const key of singlePathVars) {
    const val = env[key];
    if (typeof val === 'string' && val.length > 0) {
      const check = isPathInsideRoot(val, allowedRoot, false);
      if (!check.ok) {
        return { ok: false, reason: `Environment variable ${key}="${val}" escapes allowedRoot` };
      }
    }
  }

  const altDirs = env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  if (typeof altDirs === 'string' && altDirs.length > 0) {
    for (const entry of altDirs.split(path.delimiter)) {
      if (!entry) continue;
      const check = isPathInsideRoot(entry, allowedRoot, false);
      if (!check.ok) {
        return { ok: false, reason: `Environment variable GIT_ALTERNATE_OBJECT_DIRECTORIES entry "${entry}" escapes allowedRoot` };
      }
    }
  }

  return { ok: true };
}

export function assertSafeGitArgs(args, cwd, allowedRoot) {
  if (!Array.isArray(args)) {
    return { ok: false, reason: 'git args must be an array' };
  }

  const cwdCheck = isPathInsideRoot(cwd, allowedRoot, false);
  if (!cwdCheck.ok) {
    return { ok: false, reason: `cwd is not permitted: ${cwdCheck.reason}` };
  }

  let effectiveCwd = cwdCheck.resolvedTarget;
  let subcommand = '';
  let subArgs = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== 'string' || hasNullByte(arg)) {
      return { ok: false, reason: 'Invalid git argument' };
    }

    if (!arg.startsWith('-') || arg === '-') {
      subcommand = arg;
      subArgs = args.slice(i + 1);
      break;
    }

    if (arg === '--') {
      return { ok: false, reason: 'Unexpected "--" before git subcommand' };
    }

    if (arg === '-C') {
      if (i + 1 >= args.length) {
        return { ok: false, reason: 'Missing directory argument for git -C' };
      }
      const dirArg = args[i + 1];
      const nextCwd = path.resolve(effectiveCwd, dirArg);
      const check = isPathInsideRoot(nextCwd, allowedRoot, false);
      if (!check.ok) {
        return { ok: false, reason: `git -C "${dirArg}" escapes allowedRoot` };
      }
      effectiveCwd = check.resolvedTarget;
      i += 1;
      continue;
    }

    if (arg.startsWith('-C') && arg.length > 2) {
      const dirArg = arg.slice(2);
      const nextCwd = path.resolve(effectiveCwd, dirArg);
      const check = isPathInsideRoot(nextCwd, allowedRoot, false);
      if (!check.ok) {
        return { ok: false, reason: `git -C "${dirArg}" escapes allowedRoot` };
      }
      effectiveCwd = check.resolvedTarget;
      continue;
    }

    if (arg === '-c') {
      if (i + 1 >= args.length) {
        return { ok: false, reason: 'Missing key=value argument for git -c' };
      }
      const cfgCheck = validateConfigOverride(args[i + 1]);
      if (!cfgCheck.ok) return cfgCheck;
      i += 1;
      continue;
    }

    if (arg.startsWith('-c') && arg.length > 2) {
      const cfgCheck = validateConfigOverride(arg.slice(2));
      if (!cfgCheck.ok) return cfgCheck;
      continue;
    }

    if (arg === '--git-dir' || arg === '--work-tree') {
      if (i + 1 >= args.length || !args[i + 1]) {
        return { ok: false, reason: `Missing path argument for git ${arg}` };
      }
      const target = path.resolve(effectiveCwd, args[i + 1]);
      const check = isPathInsideRoot(target, allowedRoot, false);
      if (!check.ok) {
        return { ok: false, reason: `git ${arg} "${args[i + 1]}" escapes allowedRoot` };
      }
      i += 1;
      continue;
    }

    if (arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=')) {
      const eqIdx = arg.indexOf('=');
      const flagName = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (!val) {
        return { ok: false, reason: `Empty path for git ${flagName}` };
      }
      const target = path.resolve(effectiveCwd, val);
      const check = isPathInsideRoot(target, allowedRoot, false);
      if (!check.ok) {
        return { ok: false, reason: `git ${flagName} "${val}" escapes allowedRoot` };
      }
      continue;
    }

    if (arg === '--config-env') {
      if (i + 1 >= args.length) {
        return { ok: false, reason: 'Missing argument for git --config-env' };
      }
      const cfgCheck = validateConfigOverride(args[i + 1]);
      if (!cfgCheck.ok) return cfgCheck;
      i += 1;
      continue;
    }

    if (arg.startsWith('--config-env=')) {
      const cfgCheck = validateConfigOverride(arg.slice('--config-env='.length));
      if (!cfgCheck.ok) return cfgCheck;
      continue;
    }

    if (GLOBAL_VALUE_FLAGS.has(arg)) {
      if (i + 1 >= args.length) {
        return { ok: false, reason: `Missing argument for git ${arg}` };
      }
      i += 1;
      continue;
    }

    if (GLOBAL_BOOLEAN_FLAGS.has(arg)) {
      continue;
    }

    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1 && GLOBAL_EQUALS_FLAGS.has(arg.slice(0, eqIdx))) {
      continue;
    }

    return { ok: false, reason: `Unsupported global git option before subcommand: "${arg}"` };
  }

  if (!subcommand) {
    return { ok: true };
  }

  const normalizedCmd = subcommand.toLowerCase();

  if (ALWAYS_BLOCKED_SUBCOMMANDS.has(normalizedCmd)) {
    return { ok: false, reason: `git ${normalizedCmd} is blocked` };
  }

  switch (normalizedCmd) {
    case 'reset': {
      const { flagSection } = splitSubcommandArgs(subArgs);
      if (hasLongFlag(flagSection, '--hard') || hasLongFlag(flagSection, '--merge')) {
        return { ok: false, reason: 'git reset --hard / --merge is blocked' };
      }
      return { ok: true };
    }

    case 'clean': {
      const { flagSection } = splitSubcommandArgs(subArgs);
      if (hasLongFlag(flagSection, '--force') || hasShortFlag(flagSection, 'f')) {
        return { ok: false, reason: 'git clean -f / --force is blocked' };
      }
      return { ok: true };
    }

    case 'checkout':
      return validateCheckout(subArgs, effectiveCwd);

    case 'restore':
      return validateRestore(subArgs);

    case 'push':
      return validatePush(subArgs);

    case 'branch':
      return validateBranch(subArgs);

    case 'switch': {
      const { flagSection } = splitSubcommandArgs(subArgs);
      if (
        hasLongFlag(flagSection, '--force') ||
        hasLongFlag(flagSection, '--discard-changes') ||
        hasLongFlag(flagSection, '--merge') ||
        hasShortFlag(flagSection, 'f') ||
        hasShortFlag(flagSection, 'C') ||
        hasShortFlag(flagSection, 'm')
      ) {
        return { ok: false, reason: 'git switch with force/discard-changes/merge/-C is blocked' };
      }
      return { ok: true };
    }

    case 'gc':
      return validateGc(subArgs);

    case 'reflog': {
      const { flagSection } = splitSubcommandArgs(subArgs);
      const positionals = extractPositionalArgs(flagSection);
      const action = positionals[0]?.toLowerCase();
      if (action === 'expire' || action === 'delete') {
        return { ok: false, reason: `git reflog ${action} is blocked` };
      }
      return { ok: true };
    }

    case 'update-ref': {
      const { flagSection } = splitSubcommandArgs(subArgs);
      if (
        hasLongFlag(flagSection, '--delete') ||
        hasLongFlag(flagSection, '--stdin') ||
        hasShortFlag(flagSection, 'd')
      ) {
        return { ok: false, reason: 'git update-ref -d / --delete / --stdin is blocked' };
      }
      return { ok: true };
    }

    case 'config':
      return validateConfig(subArgs, effectiveCwd, allowedRoot);

    case 'stash': {
      const { flagSection } = splitSubcommandArgs(subArgs);
      const positionals = extractPositionalArgs(flagSection);
      const action = positionals[0]?.toLowerCase();
      if (action === 'drop' || action === 'clear') {
        return { ok: false, reason: `git stash ${action} is blocked` };
      }
      return { ok: true };
    }

    case 'worktree': {
      const { flagSection } = splitSubcommandArgs(subArgs);
      const positionals = extractPositionalArgs(flagSection);
      const action = positionals[0]?.toLowerCase();
      if (action === 'prune') {
        return { ok: false, reason: 'git worktree prune is blocked' };
      }
      if (action === 'remove' && (hasLongFlag(flagSection, '--force') || hasShortFlag(flagSection, 'f'))) {
        return { ok: false, reason: 'git worktree remove --force is blocked' };
      }
      for (const target of positionals.slice(1)) {
        const resolvedTarget = path.resolve(effectiveCwd, target);
        const check = isPathInsideRoot(resolvedTarget, allowedRoot, false);
        if (!check.ok) {
          return { ok: false, reason: `git worktree target "${target}" escapes allowedRoot` };
        }
      }
      return { ok: true };
    }

    default:
      return { ok: true };
  }
}
