#!/usr/bin/env node
/**
 * Zero-dependency, cross-platform release packager for Auto Compact.
 *
 * Produces deterministic `.tar.gz` and `.zip` plugin archives containing ONLY clean
 * distributable runtime files (excluding tests, checks, `.orca/`, `.git/`, scripts, etc.),
 * plus `SHA256SUMS.txt` and `RELEASE_NOTES.md` extracted from `CHANGELOG.md`.
 *
 * Usage:
 *   node scripts/build-release.mjs [--out-dir dist] [--tag vX.Y.Z] [--dry-run]
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, gzipSync } from 'node:zlib';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ARCHIVE_BASENAME = 'orca-auto-compact';
const JUNK_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

function parseArgs(argv) {
  const opts = { outDir: 'dist', tag: null, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--out-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) throw new Error('--out-dir requires a path');
      opts.outDir = next;
      i += 1;
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = arg.slice('--out-dir='.length);
      if (!opts.outDir) throw new Error('--out-dir requires a non-empty path');
    } else if (arg === '--tag') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) throw new Error('--tag requires a value (e.g. --tag v0.2.1)');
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

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function walkDir(dirPath, filterFn, results = []) {
  if (!existsSync(dirPath)) return results;
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    if (JUNK_FILES.has(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkDir(full, filterFn, results);
    } else if (entry.isFile()) {
      const rel = path.relative(REPO_ROOT, full).replaceAll('\\', '/');
      if (filterFn(rel, entry.name)) {
        results.push(rel);
      }
    }
  }
  return results;
}

function collectDistributableFiles() {
  const rootFiles = ['orca-plugin.json', 'LICENSE', 'README.md', 'CHANGELOG.md'];
  const files = [];

  for (const rel of rootFiles) {
    const abs = path.join(REPO_ROOT, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new Error(`Required distributable file missing: ${rel}`);
    }
    files.push(rel);
  }

  const assets = walkDir(path.join(REPO_ROOT, 'assets'), () => true);
  if (assets.length === 0) {
    throw new Error('Expected plugin assets under assets/');
  }
  files.push(...assets);

  const sources = walkDir(path.join(REPO_ROOT, 'src'), (_rel, name) => {
    if (!name.endsWith('.ts') && !name.endsWith('.tsx')) return false;
    if (/\.test\.tsx?$/.test(name) || /\.check\.tsx?$/.test(name)) return false;
    return true;
  });
  if (sources.length === 0) {
    throw new Error('Expected TypeScript source files under src/');
  }
  files.push(...sources);

  return files.sort((a, b) => a.localeCompare(b));
}

function extractChangelogSection(version) {
  const changelogPath = path.join(REPO_ROOT, 'CHANGELOG.md');
  if (!existsSync(changelogPath)) {
    throw new Error('CHANGELOG.md not found at repository root');
  }
  const text = readFileSync(changelogPath, 'utf8');
  const headingRe = new RegExp(`^## \\[${escapeRegExp(version)}\\](?:\\s+-\\s+(.+))?\\s*$`, 'm');
  const match = headingRe.exec(text);
  if (!match) {
    throw new Error(`CHANGELOG.md does not contain a "## [${version}]" section`);
  }
  const afterHeading = text.slice(match.index + match[0].length);
  const nextHeadingIdx = afterHeading.search(/^## \[/m);
  const body = (nextHeadingIdx >= 0 ? afterHeading.slice(0, nextHeadingIdx) : afterHeading)
    .replace(/\r\n/g, '\n')
    .trim();
  if (!body) {
    throw new Error(`CHANGELOG.md section "## [${version}]" is empty`);
  }
  return { date: match[1]?.trim() ?? null, body };
}

// --- Pure-Node POSIX ustar + gzip builder ---

function writeOctal(buf, offset, length, value) {
  const oct = value.toString(8);
  const padded = oct.padStart(length - 1, '0');
  if (padded.length > length - 1) {
    throw new Error(`Value ${value} overflows ustar octal field of length ${length}`);
  }
  buf.write(padded, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function buildTarHeader(archivePath, size) {
  const header = Buffer.alloc(512, 0);
  let name = archivePath;
  let prefix = '';

  if (Buffer.byteLength(archivePath, 'utf8') > 100) {
    const slash = archivePath.lastIndexOf('/', 155);
    if (slash <= 0) {
      throw new Error(`Archive path too long for POSIX ustar: ${archivePath}`);
    }
    prefix = archivePath.slice(0, slash);
    name = archivePath.slice(slash + 1);
    if (Buffer.byteLength(name, 'utf8') > 100 || Buffer.byteLength(prefix, 'utf8') > 155) {
      throw new Error(`Archive path exceeds ustar limits: ${archivePath}`);
    }
  }

  header.write(name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, 0o644); // mode
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size); // size
  writeOctal(header, 136, 12, 0); // deterministic mtime (1970-01-01T00:00:00Z)
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  header[156] = 0x30; // '0' regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) {
    header.write(prefix, 345, 155, 'utf8');
  }

  let chksum = 0;
  for (let i = 0; i < 512; i += 1) chksum += header[i];
  const chksumStr = chksum.toString(8).padStart(6, '0');
  header.write(chksumStr, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function buildTarGz(entries) {
  const chunks = [];
  for (const { archivePath, data } of entries) {
    chunks.push(buildTarHeader(archivePath, data.length));
    chunks.push(data);
    const rem = data.length % 512;
    if (rem !== 0) {
      chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  // End-of-archive marker: two 512-byte zero blocks.
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

// --- Pure-Node ZIP 2.0 (deflate/store + CRC32) builder ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  // Deterministic DOS date/time: 2026-01-01 00:00:00
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const utf8Flag = 0x0800;

  for (const { archivePath, data } of entries) {
    const nameBuf = Buffer.from(archivePath, 'utf8');
    const crc = crc32(data);
    const deflated = deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : data;

    // Local file header (30 bytes + filename)
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed 2.0
    local.writeUInt16LE(utf8Flag, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra len

    localParts.push(local, nameBuf, payload);

    // Central directory header (46 bytes + filename)
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // version made by: Unix, 2.0
    central.writeUInt16LE(20, 6); // version needed: 2.0
    central.writeUInt16LE(utf8Flag, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra len
    central.writeUInt16LE(0, 32); // comment len
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // Unix rw-r--r--
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function buildReleaseNotes({ version, tag, changelogBody, tarName, zipName, tarSha, zipSha }) {
  const folderName = `${ARCHIVE_BASENAME}-${tag}`;
  return [
    `# Auto Compact for Orca ${tag}`,
    '',
    changelogBody,
    '',
    '## Release Artifacts',
    '',
    '| File | SHA-256 |',
    '| --- | --- |',
    `| \`${tarName}\` | \`${tarSha}\` |`,
    `| \`${zipName}\` | \`${zipSha}\` |`,
    '',
    '## Verify & Install',
    '',
    '1. Verify archive integrity with `SHA256SUMS.txt`:',
    '   ```sh',
    '   # macOS / Linux',
    '   sha256sum -c SHA256SUMS.txt',
    '   ```',
    '   ```powershell',
    '   # Windows PowerShell',
    `   Get-FileHash -Algorithm SHA256 .\\${zipName}`,
    '   ```',
    '2. Extract the archive and validate/load it in Orca:',
    '   ```sh',
    `   tar -xzf ${tarName}`,
    `   orca plugin validate ./${folderName} --json`,
    `   orca plugin dev load ./${folderName} --approve <fingerprint> --json`,
    '   ```',
    '',
    `> Built cleanly for \`auto-compact\` v${version} (no test fixtures or generated \`.orca/\` typings bundled).`,
    '',
  ].join('\n');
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
      'Usage: node scripts/build-release.mjs [--out-dir dist] [--tag vX.Y.Z] [--dry-run]'
    );
    process.exit(0);
  }

  const manifestPath = path.join(REPO_ROOT, 'orca-plugin.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const version = manifest.version;
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    throw new Error(`Invalid version in orca-plugin.json: ${JSON.stringify(version)}`);
  }

  const tag = opts.tag ?? `v${version}`;
  if (opts.tag !== null && opts.tag !== `v${version}`) {
    throw new Error(
      `Tag parity failure: --tag is "${opts.tag}" but orca-plugin.json version is "${version}" (expected "v${version}")`
    );
  }

  const { body: changelogBody } = extractChangelogSection(version);
  const files = collectDistributableFiles();
  const rootPrefix = `${ARCHIVE_BASENAME}-${tag}`;
  const entries = files.map((rel) => ({
    rel,
    archivePath: `${rootPrefix}/${rel}`,
    data: readFileSync(path.join(REPO_ROOT, rel)),
  }));

  const tarName = `${ARCHIVE_BASENAME}-${tag}.tar.gz`;
  const zipName = `${ARCHIVE_BASENAME}-${tag}.zip`;
  const tarBuf = buildTarGz(entries);
  const zipBuf = buildZip(entries);
  const tarSha = sha256Hex(tarBuf);
  const zipSha = sha256Hex(zipBuf);

  const checksumsText = `${tarSha}  ${tarName}\n${zipSha}  ${zipName}\n`;
  const releaseNotes = buildReleaseNotes({
    version,
    tag,
    changelogBody,
    tarName,
    zipName,
    tarSha,
    zipSha,
  });

  if (opts.dryRun) {
    console.log(`[DRY-RUN] Release ${tag} validated (${files.length} distributable files):`);
    for (const f of files) console.log(`  + ${f}`);
    console.log(`  ${tarName}: ${tarBuf.length} bytes (sha256: ${tarSha})`);
    console.log(`  ${zipName}: ${zipBuf.length} bytes (sha256: ${zipSha})`);
    console.log(`  RELEASE_NOTES.md: ${Buffer.byteLength(releaseNotes, 'utf8')} bytes`);
    return;
  }

  const outAbs = path.resolve(REPO_ROOT, opts.outDir);
  mkdirSync(outAbs, { recursive: true });
  writeFileSync(path.join(outAbs, tarName), tarBuf);
  writeFileSync(path.join(outAbs, zipName), zipBuf);
  writeFileSync(path.join(outAbs, 'SHA256SUMS.txt'), checksumsText, 'utf8');
  writeFileSync(path.join(outAbs, 'RELEASE_NOTES.md'), releaseNotes, 'utf8');

  console.log(`[PASS] Built release artifacts for ${tag} in ${path.relative(REPO_ROOT, outAbs) || '.'}:`);
  console.log(`  - ${tarName} (${tarBuf.length} bytes)`);
  console.log(`  - ${zipName} (${zipBuf.length} bytes)`);
  console.log(`  - SHA256SUMS.txt`);
  console.log(`  - RELEASE_NOTES.md`);
  console.log(`  Bundled ${files.length} files: ${files.join(', ')}`);
}

try {
  main();
} catch (err) {
  console.error(`[FAIL] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
