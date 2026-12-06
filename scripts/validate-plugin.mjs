#!/usr/bin/env node
/**
 * Zero-dependency validator for Auto Compact (Orca plugin manifest v2).
 *
 * Usage:
 *   node scripts/validate-plugin.mjs [--tag vX.Y.Z] [--strict-clean] [--json]
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const EXECUTION_MODES = new Set(['trusted-worker', 'sandboxed-worker', 'frame-only']);
const SETTING_TYPES = new Set(['boolean', 'integer', 'number', 'string', 'enum', 'select']);

const KNOWN_ORCA_CAPABILITIES = new Set([
  'agent:read',
  'agent:launch',
  'history:read',
  'workspace:read',
  'workspace:write',
  'workspace:create',
  'project:read',
  'project:write',
  'terminal:read',
  'terminal:send',
  'terminal:create',
  'terminal:close',
  'storage:own',
  'settings:own',
  'secrets:own',
  'notifications:show',
  'automation:read',
  'automation:write',
  'appearance:read',
  'appearance:write',
  'editor:read',
  'editor:write',
  'commands:run',
  'shell:openExternal',
  'files:saveAs',
  'statusBar:update',
  'network:fetch',
  'clipboard:read',
  'clipboard:write',
]);

const SAFE_PLACEHOLDER_USERS = new Set([
  'user',
  'username',
  'your-user',
  'your_user',
  'yourname',
  'dev',
  'developer',
  'alice',
  'bob',
  'example',
  'test',
  'runner',
  'default',
  'public',
  'shared',
  'ubuntu',
  'vscode',
  'node',
]);

const PERSONAL_PATH_PATTERNS = [
  {
    label: 'Windows home path',
    regex: /(?:^|[\s"'`(=:])[A-Za-z]:[/\\]{1,2}Users[/\\]{1,2}([A-Za-z0-9._-]{2,})(?:[/\\]|$|[\s"'`),;])/g,
  },
  {
    label: 'macOS home path',
    regex: /(?:^|[\s"'`(=])\/Users\/([A-Za-z0-9._-]{2,})(?:\/|$|[\s"'`),;])/g,
  },
  {
    label: 'Linux home path',
    regex: /(?:^|[\s"'`(=:])\/home\/([A-Za-z0-9._-]{2,})(?:\/|$|[\s"'`),;])/g,
  },
];

const CONFLICT_MARKER_RE = /^(?:<{7}\s|={7}$|>{7}\s)/m;

function parseArgs(argv) {
  const opts = { tag: null, strictClean: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--strict-clean') {
      opts.strictClean = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--tag') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--tag requires a value (e.g. --tag v0.2.1)');
      }
      opts.tag = next;
      i += 1;
    } else if (arg.startsWith('--tag=')) {
      opts.tag = arg.slice('--tag='.length);
      if (!opts.tag) throw new Error('--tag requires a non-empty value');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveInsideRepo(relPath, fieldName, errors) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    errors.push(`${fieldName} must be a non-empty relative path string`);
    return null;
  }
  if (path.isAbsolute(relPath) || relPath.startsWith('~') || relPath.includes('\\')) {
    errors.push(`${fieldName} must be a relative POSIX path (got "${relPath}")`);
    return null;
  }
  const abs = path.resolve(REPO_ROOT, relPath);
  const rel = path.relative(REPO_ROOT, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    errors.push(`${fieldName} escapes repository root: "${relPath}"`);
    return null;
  }
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    errors.push(`${fieldName} references missing file: "${relPath}"`);
    return null;
  }
  return abs;
}

function collectFilesRecursive(dirPath, out = []) {
  if (!existsSync(dirPath)) return out;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function scanTextFileForHygiene(filePath, errors) {
  const rel = path.relative(REPO_ROOT, filePath).replaceAll('\\', '/');
  const content = readFileSync(filePath, 'utf8');

  if (CONFLICT_MARKER_RE.test(content)) {
    errors.push(`Git merge conflict marker found in ${rel}`);
  }

  const lines = content.split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    for (const { label, regex } of PERSONAL_PATH_PATTERNS) {
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(line)) !== null) {
        const username = match[1].toLowerCase();
        if (!SAFE_PLACEHOLDER_USERS.has(username)) {
          errors.push(
            `Forbidden personal ${label} detected in ${rel}:${lineIdx + 1} (username "${match[1]}")`
          );
        }
      }
    }
  }
}

function validateSettings(settings, errors) {
  if (settings === undefined) return;
  if (!Array.isArray(settings)) {
    errors.push('contributes.settings must be an array');
    return;
  }

  const seenKeys = new Set();
  for (let i = 0; i < settings.length; i += 1) {
    const s = settings[i];
    const prefix = `contributes.settings[${i}]`;
    if (!isPlainObject(s)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }
    if (typeof s.key !== 'string' || !s.key.trim()) {
      errors.push(`${prefix}.key must be a non-empty string`);
    } else if (seenKeys.has(s.key)) {
      errors.push(`Duplicate setting key "${s.key}" in contributes.settings`);
    } else {
      seenKeys.add(s.key);
    }

    if (typeof s.title !== 'string' || !s.title.trim()) {
      errors.push(`${prefix} (${s.key ?? '?'}) must have a non-empty title`);
    }

    if (typeof s.type !== 'string' || !SETTING_TYPES.has(s.type)) {
      errors.push(
        `${prefix} (${s.key ?? '?'}) has invalid type "${String(s.type)}" (allowed: ${[...SETTING_TYPES].join(', ')})`
      );
      continue;
    }

    if (!Object.prototype.hasOwnProperty.call(s, 'default')) {
      errors.push(`${prefix} (${s.key ?? '?'}) is missing required "default" value`);
      continue;
    }

    const d = s.default;
    if (s.type === 'boolean') {
      if (typeof d !== 'boolean') {
        errors.push(`${prefix} (${s.key}) default must be boolean`);
      }
    } else if (s.type === 'integer' || s.type === 'number') {
      const validNum =
        typeof d === 'number' && Number.isFinite(d) && (s.type !== 'integer' || Number.isInteger(d));
      if (!validNum) {
        errors.push(`${prefix} (${s.key}) default must be a valid ${s.type}`);
      }
      if (s.minimum !== undefined) {
        const validMin =
          typeof s.minimum === 'number' &&
          Number.isFinite(s.minimum) &&
          (s.type !== 'integer' || Number.isInteger(s.minimum));
        if (!validMin) errors.push(`${prefix} (${s.key}) minimum must be a valid ${s.type}`);
        else if (validNum && d < s.minimum) {
          errors.push(`${prefix} (${s.key}) default (${d}) is below minimum (${s.minimum})`);
        }
      }
      if (s.maximum !== undefined) {
        const validMax =
          typeof s.maximum === 'number' &&
          Number.isFinite(s.maximum) &&
          (s.type !== 'integer' || Number.isInteger(s.maximum));
        if (!validMax) errors.push(`${prefix} (${s.key}) maximum must be a valid ${s.type}`);
        else if (validNum && d > s.maximum) {
          errors.push(`${prefix} (${s.key}) default (${d}) exceeds maximum (${s.maximum})`);
        }
      }
      if (typeof s.minimum === 'number' && typeof s.maximum === 'number' && s.minimum > s.maximum) {
        errors.push(`${prefix} (${s.key}) minimum (${s.minimum}) > maximum (${s.maximum})`);
      }
    } else if (s.type === 'string') {
      if (typeof d !== 'string') {
        errors.push(`${prefix} (${s.key}) default must be string`);
      } else if (s.maxLength !== undefined) {
        if (!Number.isInteger(s.maxLength) || s.maxLength <= 0) {
          errors.push(`${prefix} (${s.key}) maxLength must be a positive integer`);
        } else if (d.length > s.maxLength) {
          errors.push(`${prefix} (${s.key}) default length exceeds maxLength (${s.maxLength})`);
        }
      }
    } else if (s.type === 'enum' || s.type === 'select') {
      const choices = Array.isArray(s.options) ? s.options : Array.isArray(s.enum) ? s.enum : null;
      if (!choices || choices.length === 0) {
        errors.push(`${prefix} (${s.key}) must define a non-empty options/enum array`);
      } else {
        const values = choices.map((c) => (isPlainObject(c) && 'value' in c ? c.value : c));
        if (!values.includes(d)) {
          errors.push(`${prefix} (${s.key}) default "${String(d)}" is not in declared options`);
        }
      }
    }
  }
}

function validateChangelogHasVersion(version, errors) {
  const changelogPath = path.join(REPO_ROOT, 'CHANGELOG.md');
  if (!existsSync(changelogPath)) {
    errors.push('CHANGELOG.md is missing (required for --tag release validation)');
    return;
  }
  const text = readFileSync(changelogPath, 'utf8');
  const headingRe = new RegExp(`^## \\[${escapeRegExp(version)}\\](?:\\s+-\\s+.+|\\s*)$`, 'm');
  const match = headingRe.exec(text);
  if (!match) {
    errors.push(`CHANGELOG.md does not contain a "## [${version}]" section`);
    return;
  }
  const afterHeading = text.slice(match.index + match[0].length);
  const nextSectionIdx = afterHeading.search(/^## \[/m);
  const sectionBody = (nextSectionIdx >= 0 ? afterHeading.slice(0, nextSectionIdx) : afterHeading).trim();
  if (!sectionBody) {
    errors.push(`CHANGELOG.md section "## [${version}]" is empty`);
  }
}

function validateStrictClean(errors) {
  let raw;
  try {
    raw = execFileSync('git', ['ls-files', '-z'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    errors.push(`--strict-clean failed to inspect git tracked files: ${err.message}`);
    return;
  }

  const tracked = raw.split('\0').filter(Boolean);
  for (const file of tracked) {
    if (
      file === '.orca' ||
      file.startsWith('.orca/') ||
      file === 'dist' ||
      file.startsWith('dist/') ||
      file === 'node_modules' ||
      file.startsWith('node_modules/') ||
      file === '.env' ||
      (file.startsWith('.env.') && file !== '.env.example')
    ) {
      errors.push(`Forbidden artifact is git-tracked (--strict-clean): "${file}"`);
    }
  }
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }

  if (opts.help) {
    console.log(
      'Usage: node scripts/validate-plugin.mjs [--tag vX.Y.Z] [--strict-clean] [--json]'
    );
    process.exit(0);
  }

  const errors = [];
  const manifestPath = path.join(REPO_ROOT, 'orca-plugin.json');
  let manifest = null;

  if (!existsSync(manifestPath)) {
    errors.push('Missing orca-plugin.json at repository root');
  } else {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      errors.push(`orca-plugin.json is not valid JSON: ${err.message}`);
    }
  }

  if (manifest !== null) {
    if (!isPlainObject(manifest)) {
      errors.push('orca-plugin.json root must be a JSON object');
    } else {
      if (manifest.manifestVersion !== 2) {
        errors.push(`manifestVersion must be 2 (got ${JSON.stringify(manifest.manifestVersion)})`);
      }
      if (typeof manifest.version !== 'string' || !SEMVER_RE.test(manifest.version)) {
        errors.push(`version must be valid SemVer (got ${JSON.stringify(manifest.version)})`);
      }
      if (typeof manifest.id !== 'string' || !SLUG_RE.test(manifest.id)) {
        errors.push(`id must be a lowercase slug (got ${JSON.stringify(manifest.id)})`);
      }
      for (const reqStr of ['name', 'description', 'license', 'main']) {
        if (typeof manifest[reqStr] !== 'string' || !manifest[reqStr].trim()) {
          errors.push(`Required string field "${reqStr}" is missing or empty`);
        }
      }
      if (typeof manifest.execution !== 'string' || !EXECUTION_MODES.has(manifest.execution)) {
        errors.push(
          `execution must be one of ${[...EXECUTION_MODES].join(', ')} (got ${JSON.stringify(manifest.execution)})`
        );
      }
      if (!Number.isInteger(manifest.pluginApi) || manifest.pluginApi < 1) {
        errors.push(`pluginApi must be an integer >= 1 (got ${JSON.stringify(manifest.pluginApi)})`);
      }

      // Referenced files
      if (typeof manifest.main === 'string') {
        resolveInsideRepo(manifest.main, 'main', errors);
      }
      if (typeof manifest.license === 'string' && manifest.license.trim()) {
        if (!existsSync(path.join(REPO_ROOT, 'LICENSE'))) {
          errors.push('LICENSE file missing at repository root');
        }
      }
      resolveInsideRepo(manifest.icon, 'icon', errors);

      if (!isPlainObject(manifest.cover)) {
        errors.push('cover must be an object with "path" and "alt"');
      } else {
        resolveInsideRepo(manifest.cover.path, 'cover.path', errors);
        if (typeof manifest.cover.alt !== 'string' || !manifest.cover.alt.trim()) {
          errors.push('cover.alt must be a non-empty string');
        }
      }

      if (!Array.isArray(manifest.screenshots) || manifest.screenshots.length === 0) {
        errors.push('screenshots must be a non-empty array');
      } else {
        manifest.screenshots.forEach((shot, idx) => {
          if (!isPlainObject(shot)) {
            errors.push(`screenshots[${idx}] must be an object`);
            return;
          }
          resolveInsideRepo(shot.path, `screenshots[${idx}].path`, errors);
          if (typeof shot.alt !== 'string' || !shot.alt.trim()) {
            errors.push(`screenshots[${idx}].alt must be a non-empty string`);
          }
        });
      }

      // Contributes
      if (!isPlainObject(manifest.contributes)) {
        errors.push('contributes must be an object');
      } else {
        const { panels, commands, statusBarItems, events, hooks, settings } = manifest.contributes;
        if (panels !== undefined) {
          if (!Array.isArray(panels)) {
            errors.push('contributes.panels must be an array');
          } else {
            const seenPanels = new Set();
            panels.forEach((p, idx) => {
              if (!isPlainObject(p)) {
                errors.push(`contributes.panels[${idx}] must be an object`);
                return;
              }
              if (typeof p.id !== 'string' || !p.id.trim()) {
                errors.push(`contributes.panels[${idx}].id must be a non-empty string`);
              } else if (seenPanels.has(p.id)) {
                errors.push(`Duplicate panel id "${p.id}"`);
              } else {
                seenPanels.add(p.id);
              }
              if (typeof p.title !== 'string' || !p.title.trim()) {
                errors.push(`contributes.panels[${idx}].title must be a non-empty string`);
              }
              resolveInsideRepo(p.entry, `contributes.panels[${idx}].entry`, errors);
            });
          }
        }

        if (commands !== undefined) {
          if (!Array.isArray(commands)) {
            errors.push('contributes.commands must be an array');
          } else {
            const seenCmds = new Set();
            commands.forEach((c, idx) => {
              if (!isPlainObject(c) || typeof c.id !== 'string' || !c.id.trim()) {
                errors.push(`contributes.commands[${idx}] must have a non-empty string id`);
              } else if (seenCmds.has(c.id)) {
                errors.push(`Duplicate command id "${c.id}"`);
              } else {
                seenCmds.add(c.id);
              }
            });
          }
        }

        if (statusBarItems !== undefined) {
          if (!Array.isArray(statusBarItems)) {
            errors.push('contributes.statusBarItems must be an array');
          } else {
            const seenItems = new Set();
            statusBarItems.forEach((item, idx) => {
              if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id.trim()) {
                errors.push(`contributes.statusBarItems[${idx}] must have a non-empty string id`);
              } else if (seenItems.has(item.id)) {
                errors.push(`Duplicate statusBarItem id "${item.id}"`);
              } else {
                seenItems.add(item.id);
              }
            });
          }
        }

        if (events !== undefined) {
          if (!Array.isArray(events)) {
            errors.push('contributes.events must be an array');
          } else {
            const seenEvents = new Set();
            events.forEach((e, idx) => {
              if (!isPlainObject(e) || typeof e.on !== 'string' || !e.on.trim()) {
                errors.push(`contributes.events[${idx}] must have a non-empty string "on"`);
              } else if (seenEvents.has(e.on)) {
                errors.push(`Duplicate event subscription "${e.on}"`);
              } else {
                seenEvents.add(e.on);
              }
            });
          }
        }

        if (hooks !== undefined) {
          if (!Array.isArray(hooks)) {
            errors.push('contributes.hooks must be an array');
          } else {
            const seenHooks = new Set();
            hooks.forEach((h, idx) => {
              if (!isPlainObject(h) || typeof h.event !== 'string' || !h.event.trim()) {
                errors.push(`contributes.hooks[${idx}] must have a non-empty string "event"`);
              } else if (seenHooks.has(h.event)) {
                errors.push(`Duplicate hook registration "${h.event}"`);
              } else {
                seenHooks.add(h.event);
              }
            });
          }
        }

        validateSettings(settings, errors);
      }

      // Capabilities
      if (!Array.isArray(manifest.capabilities) || manifest.capabilities.length === 0) {
        errors.push('capabilities must be a non-empty array');
      } else {
        const seenCaps = new Set();
        manifest.capabilities.forEach((cap, idx) => {
          if (!isPlainObject(cap) || typeof cap.kind !== 'string' || !cap.kind.trim()) {
            errors.push(`capabilities[${idx}] must be an object with a non-empty "kind" string`);
            return;
          }
          if (!KNOWN_ORCA_CAPABILITIES.has(cap.kind)) {
            errors.push(`Unknown Orca capability kind "${cap.kind}" at capabilities[${idx}]`);
          }
          if (seenCaps.has(cap.kind)) {
            errors.push(`Duplicate capability kind "${cap.kind}"`);
          }
          seenCaps.add(cap.kind);
        });
      }

      // Tag & CHANGELOG parity
      if (opts.tag !== null) {
        if (!opts.tag.startsWith('v') || !SEMVER_RE.test(opts.tag.slice(1))) {
          errors.push(`--tag must match "vX.Y.Z" SemVer format (got "${opts.tag}")`);
        } else {
          const tagVersion = opts.tag.slice(1);
          if (manifest.version !== tagVersion) {
            errors.push(
              `Tag version mismatch: tag is "${opts.tag}" (${tagVersion}) but orca-plugin.json version is "${manifest.version}"`
            );
          }
          validateChangelogHasVersion(tagVersion, errors);
        }
      }
    }

    // Scan manifest + src/** for leaked personal home paths & merge conflict markers
    scanTextFileForHygiene(manifestPath, errors);
    const srcFiles = collectFilesRecursive(path.join(REPO_ROOT, 'src'));
    for (const file of srcFiles) {
      scanTextFileForHygiene(file, errors);
    }
  }

  if (opts.strictClean) {
    validateStrictClean(errors);
  }

  const result = {
    valid: errors.length === 0,
    version: manifest?.version ?? null,
    id: manifest?.id ?? null,
    tagChecked: opts.tag,
    strictClean: opts.strictClean,
    settingsCount: Array.isArray(manifest?.contributes?.settings)
      ? manifest.contributes.settings.length
      : 0,
    capabilitiesCount: Array.isArray(manifest?.capabilities) ? manifest.capabilities.length : 0,
    errors,
  };

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.valid) {
    console.log(
      `[PASS] orca-plugin.json valid (${result.id} v${result.version}, ${result.settingsCount} settings, ${result.capabilitiesCount} capabilities` +
        `${opts.tag ? `, tag ${opts.tag} + CHANGELOG matched` : ''}` +
        `${opts.strictClean ? ', git tree clean' : ''})`
    );
  } else {
    console.error(`[FAIL] Plugin validation failed with ${errors.length} error(s):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
  }

  process.exit(result.valid ? 0 : 1);
}

main();
