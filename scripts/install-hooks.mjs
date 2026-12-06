#!/usr/bin/env node
/**
 * Configures Git to use the repository-tracked `.githooks` directory and reports
 * availability of local verification tools (`node`, `gitleaks`, `pre-commit`, `orca`).
 *
 * Usage:
 *   node scripts/install-hooks.mjs [--status | --uninstall]
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOKS_DIR = '.githooks';
const PRE_COMMIT_HOOK = path.join(REPO_ROOT, HOOKS_DIR, 'pre-commit');

function runGit(args, allowFail = false) {
  try {
    return execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    if (allowFail) return null;
    throw err;
  }
}

function findExecutable(cmd, versionArgs = ['--version']) {
  try {
    const out = execFileSync(cmd, versionArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    return out.split(/\r?\n/)[0] || 'installed';
  } catch {
    return null;
  }
}

function findOrca() {
  const fromPath = findExecutable('orca', ['--version']);
  if (fromPath) return `PATH (${fromPath})`;

  const candidates = [];
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Orca.app/Contents/MacOS/orca');
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function printStatus() {
  const currentHooksPath = runGit(['config', '--local', '--get', 'core.hooksPath'], true) ?? '(default .git/hooks)';
  const gitleaksVer = findExecutable('gitleaks', ['version']);
  const preCommitVer = findExecutable('pre-commit', ['--version']);
  const orcaLoc = findOrca();

  console.log('Auto Compact Git Hooks Status');
  console.log(`  repo:            ${REPO_ROOT}`);
  console.log(`  core.hooksPath:  ${currentHooksPath}`);
  console.log(`  node:            ${process.version}`);
  console.log(`  gitleaks:        ${gitleaksVer ?? 'not installed (built-in Node staged secret scanner will run)'}`);
  console.log(`  pre-commit:      ${preCommitVer ?? 'not installed (optional)'}`);
  console.log(`  orca CLI:        ${orcaLoc ?? 'not found (orca plugin validate/test skipped in hook)'}`);
}

function main() {
  const arg = process.argv[2];
  const top = runGit(['rev-parse', '--show-toplevel'], true);
  if (!top) {
    console.error('[FAIL] Not inside a Git repository.');
    process.exit(1);
  }

  if (arg === '--status') {
    printStatus();
    return;
  }

  if (arg === '--uninstall') {
    runGit(['config', '--local', '--unset', 'core.hooksPath'], true);
    console.log('[OK] Unset local git core.hooksPath.');
    printStatus();
    return;
  }

  if (!existsSync(PRE_COMMIT_HOOK)) {
    console.error(`[FAIL] Missing hook file: ${PRE_COMMIT_HOOK}`);
    process.exit(1);
  }

  runGit(['config', '--local', 'core.hooksPath', HOOKS_DIR]);
  if (process.platform !== 'win32') {
    chmodSync(PRE_COMMIT_HOOK, 0o755);
  }

  console.log(`[OK] Configured git core.hooksPath -> ${HOOKS_DIR}`);
  printStatus();
}

main();
