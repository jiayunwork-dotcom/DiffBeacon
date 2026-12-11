/**
 * Public/Pages source-map boundary for the DiffBeacon web bundle.
 *
 * The web entry bundles the private `diffbeacon-core` workspace package together with the public
 * `client/src` page code and third-party modules. A normal Vite build emits one complete map per
 * chunk, and that map carries every bundled source path and `sourcesContent` body — including
 * `packages/core/src/**`, which is not separately published.
 *
 * This module splits that one build's maps into two views of the *same emitted script bytes*:
 *
 * - the public map left in `dist/assets` has every internal-package segment, source, name and
 *   content removed and its VLQ mappings reindexed, so the shipped `sourceMappingURL` resolves to
 *   a map that can only locate public `client/src` (and third-party) code;
 * - the untouched original map is written to a local diagnostics directory outside the upload
 *   tree, together with a hash manifest that binds it to the exact public map and script from the
 *   same build. It is the diagnostic material an operator uses to symbolicate both page and core
 *   positions.
 *
 * The gate in `scripts/pages-public-gate.mjs` audits an upload directory with the same predicates
 * and uses the manifest to reject even an unreferenced copy of a complete local map.
 *
 * The VLQ codec below is deliberately dependency-free: these scripts run from a plain
 * `node scripts/...` invocation and must not depend on a transitive package being hoisted.
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SOURCE_BOUNDARY_SCHEMA_VERSION = 1;
export const DEFAULT_DIAG_DIRNAME = '.source-diagnostics';

/**
 * Project-relative source prefixes that belong to the private internal engine package
 * (`packages/core/package.json` names it `diffbeacon-core` and sets `"private": true`). The web
 * bundle reaches it through the `@core` alias in `vite.config.ts`.
 */
export const INTERNAL_SOURCE_PREFIXES = ['packages/core/'];

/** Path segments that identify the internal package even if a map rewrites the prefix. */
export const INTERNAL_SOURCE_SEGMENTS = ['diffbeacon-core'];

/**
 * Stable literals unique to `packages/core/src` source. The path/source-index checks are the
 * primary boundary; these fingerprints catch a map that stripped its `sources` paths but kept
 * internal `sourcesContent` bodies (for example an inlined data-URL map).
 */
export const INTERNAL_SOURCE_FINGERPRINTS = [
  'truncated-hunk',
  'hunk-count-mismatch',
  'unrecognized-hunk-header',
];

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_CHAR_TO_INT = new Map([...VLQ_CHARS].map((char, index) => [char, index]));

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function sha256File(absolutePath) {
  return sha256(readFileSync(absolutePath));
}

/** Normalize a map source path the way the build writes it (POSIX separators). */
export function normalizeSourcePath(source) {
  return String(source ?? '').replaceAll('\\', '/');
}

/**
 * Whether a source-map `sources` entry belongs to the internal `diffbeacon-core` boundary.
 * Match is on normalized project-relative paths and on the package name as a path segment, so a
 * Windows-style separator or a `diffbeacon-core/...`-style prefix is still caught.
 */
export function isInternalSource(source) {
  const normalized = normalizeSourcePath(source);
  if (normalized === '') return false;
  if (INTERNAL_SOURCE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  return normalized.split('/').some((segment) => INTERNAL_SOURCE_SEGMENTS.includes(segment));
}

/** True when arbitrary map text (raw JSON or decoded inline-map text) names the boundary. */
export function textNamesInternalBoundary(text) {
  const normalized = normalizeSourcePath(text);
  if (INTERNAL_SOURCE_PREFIXES.some((prefix) => normalized.includes(prefix))) return true;
  if (INTERNAL_SOURCE_SEGMENTS.some((name) => normalized.includes(name))) return true;
  return INTERNAL_SOURCE_FINGERPRINTS.some((fingerprint) => normalized.includes(fingerprint));
}

/* ---------------------------------------------------------------------------
 * VLQ source-map codec (segment arrays use the same absolute shape as
 * `@jridgewell/sourcemap-codec`: `[generatedColumn, sourceIndex, originalLineRaw,
 * originalColumn, nameIndex?]`; original line is zero-based in the encoded form).
 * ------------------------------------------------------------------------- */

export function encodeVlq(value) {
  let signed = value < 0 ? (-value << 1) | 1 : value << 1;
  let encoded = '';
  do {
    let digit = signed & 31;
    signed >>>= 5;
    if (signed > 0) digit |= 32;
    encoded += VLQ_CHARS[digit];
  } while (signed > 0);
  return encoded;
}

/** Decode one VLQ integer starting at `start`; returns the value and the next index. */
function decodeVlq(text, start) {
  let result = 0;
  let shift = 0;
  let index = start;
  let digit;
  do {
    const char = text[index];
    if (char === undefined) throw new Error('source map mappings ended inside a VLQ value');
    digit = VLQ_CHAR_TO_INT.get(char);
    if (digit === undefined) throw new Error(`invalid VLQ character in source map: ${char}`);
    result |= (digit & 31) << shift;
    shift += 5;
    index += 1;
  } while (digit & 32);
  const negative = result & 1;
  result >>>= 1;
  return { value: negative ? -result : result, next: index };
}

function decodeSegment(segmentText) {
  const fields = [];
  let index = 0;
  while (index < segmentText.length) {
    const decoded = decodeVlq(segmentText, index);
    fields.push(decoded.value);
    index = decoded.next;
  }
  return fields;
}

/**
 * Decode a `mappings` string into absolute segment arrays, one array per generated line.
 * Generated-column deltas reset at every semicolon; the source/original/name accumulators carry
 * across lines exactly as the source-map specification requires.
 */
export function decodeMappings(mappings) {
  const decodedLines = [];
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;

  for (const lineText of String(mappings ?? '').split(';')) {
    const segments = [];
    let generatedColumn = 0;
    if (lineText.length > 0) {
      for (const segmentText of lineText.split(',')) {
        const fields = decodeSegment(segmentText);
        if (fields.length === 0) continue;
        generatedColumn += fields[0] ?? 0;
        if (fields.length === 1) {
          segments.push([generatedColumn]);
          continue;
        }
        sourceIndex += fields[1] ?? 0;
        originalLine += fields[2] ?? 0;
        originalColumn += fields[3] ?? 0;
        const segment = [generatedColumn, sourceIndex, originalLine, originalColumn];
        if (fields.length >= 5) {
          nameIndex += fields[4] ?? 0;
          segment.push(nameIndex);
        }
        segments.push(segment);
      }
    }
    decodedLines.push(segments);
  }
  return decodedLines;
}

/** Encode absolute segment arrays back into a `mappings` string with delta VLQ fields. */
export function encodeMappings(decodedLines) {
  const lines = [];
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;

  for (const segments of decodedLines) {
    const encodedSegments = [];
    let generatedColumn = 0;
    for (const segment of segments) {
      let encoded = encodeVlq(segment[0] - generatedColumn);
      generatedColumn = segment[0];
      if (segment.length === 1) {
        encodedSegments.push(encoded);
        continue;
      }
      encoded += encodeVlq(segment[1] - sourceIndex);
      sourceIndex = segment[1];
      encoded += encodeVlq(segment[2] - originalLine);
      originalLine = segment[2];
      encoded += encodeVlq(segment[3] - originalColumn);
      originalColumn = segment[3];
      if (segment.length === 5) {
        encoded += encodeVlq(segment[4] - nameIndex);
        nameIndex = segment[4];
      }
      encodedSegments.push(encoded);
    }
    lines.push(encodedSegments.join(','));
  }
  return lines.join(';');
}

/**
 * Remove every mapping segment that names an internal source, rebuild `sources` /
 * `sourcesContent` / `names` and reindex the remaining VLQ fields. The returned map describes the
 * exact same generated script: retained segments keep their generated and original coordinates.
 *
 * Dropped segments simply have no mapping in the public map; a position that only belonged to the
 * internal package therefore has no segment back to it. Because source-map consumers use
 * greatest-lower-bound lookup, a query just before a surviving segment may resolve to that public
 * neighbour — it can never resolve to the removed package.
 */
export function sanitizeSourceMap(map) {
  if (!map || typeof map !== 'object' || !Array.isArray(map.sources)) {
    throw new Error('sanitizeSourceMap expects a source map object with a sources array');
  }
  const oldSources = map.sources;
  const internalByOldIndex = oldSources.map((source) => isInternalSource(source));
  const keptSourceOldIndices = oldSources
    .map((_, index) => index)
    .filter((index) => !internalByOldIndex[index]);
  const oldSourceToNew = new Map(
    keptSourceOldIndices.map((oldIndex, newIndex) => [oldIndex, newIndex]),
  );

  const decodedLines = decodeMappings(map.mappings);
  const keptNameOldIndices = new Set();
  const publicLines = decodedLines.map((segments) => {
    const kept = [];
    for (const segment of segments) {
      if (segment.length === 1) {
        kept.push(segment);
        continue;
      }
      const oldSourceIndex = segment[1];
      const newSourceIndex = oldSourceToNew.get(oldSourceIndex);
      if (newSourceIndex === undefined) continue; // segment belonged to the internal package
      const rewritten = [segment[0], newSourceIndex, segment[2], segment[3]];
      if (segment.length === 5) {
        keptNameOldIndices.add(segment[4]);
        rewritten.push(segment[4]); // old name index; remapped after the names table is built
      }
      kept.push(rewritten);
    }
    return kept;
  });

  const oldNames = Array.isArray(map.names) ? map.names : [];
  const keptNameOldList = oldNames
    .map((_, index) => index)
    .filter((index) => keptNameOldIndices.has(index));
  const oldNameToNew = new Map(keptNameOldList.map((oldIndex, newIndex) => [oldIndex, newIndex]));
  const publicNames = keptNameOldList.map((oldIndex) => oldNames[oldIndex]);

  for (const segments of publicLines) {
    for (const segment of segments) {
      if (segment.length === 5) {
        const newNameIndex = oldNameToNew.get(segment[4]);
        if (newNameIndex === undefined)
          throw new Error('internal error: retained segment lost its name');
        segment[4] = newNameIndex;
      }
    }
  }

  const publicMap = { ...map };
  publicMap.version = 3;
  publicMap.sources = keptSourceOldIndices.map((oldIndex) => oldSources[oldIndex]);
  if (Array.isArray(map.sourcesContent)) {
    publicMap.sourcesContent = keptSourceOldIndices.map(
      (oldIndex) => map.sourcesContent?.[oldIndex] ?? null,
    );
  } else {
    delete publicMap.sourcesContent;
  }
  publicMap.names = publicNames;
  publicMap.mappings = encodeMappings(publicLines);

  // DevTools ignore lists index into `sources`; remap surviving entries and drop internal ones.
  const oldIgnore = Array.isArray(map.x_google_ignoreList)
    ? map.x_google_ignoreList
    : Array.isArray(map.ignoreList)
      ? map.ignoreList
      : undefined;
  delete publicMap.x_google_ignoreList;
  delete publicMap.ignoreList;
  if (oldIgnore) {
    const remapped = oldIgnore
      .map((oldIndex) => oldSourceToNew.get(oldIndex))
      .filter((newIndex) => newIndex !== undefined);
    if (remapped.length > 0) publicMap.x_google_ignoreList = remapped;
  }

  return {
    map: publicMap,
    removedSourceCount: oldSources.length - keptSourceOldIndices.length,
    removedNameCount: oldNames.length - publicNames.length,
  };
}

/**
 * Structural audit of one parsed map. Returns finding objects (never throws on a leak; malformed
 * maps are findings too so the gate stays fail-closed).
 */
export function auditSourceMap(map, label = 'source map') {
  const findings = [];
  if (!map || typeof map !== 'object') {
    findings.push({ code: 'invalid-source-map', detail: `${label} is not a map object` });
    return findings;
  }
  if (!Array.isArray(map.sources)) {
    findings.push({ code: 'invalid-source-map', detail: `${label} has no sources array` });
  } else {
    map.sources.forEach((source, index) => {
      if (isInternalSource(source)) {
        findings.push({
          code: 'internal-source-path',
          detail: `${label} sources[${index}] names the internal package: ${normalizeSourcePath(source)}`,
        });
      }
    });
  }
  if (typeof map.mappings !== 'string') {
    findings.push({ code: 'invalid-source-map', detail: `${label} has no mappings string` });
  }
  if (Array.isArray(map.sourcesContent)) {
    map.sourcesContent.forEach((content, index) => {
      if (typeof content === 'string' && textNamesInternalBoundary(content)) {
        const source = Array.isArray(map.sources) ? map.sources[index] : undefined;
        // A path finding above already names aligned internal sources; this covers pathless bodies.
        if (source && !isInternalSource(source)) {
          findings.push({
            code: 'internal-source-body',
            detail: `${label} sourcesContent[${index}] (${normalizeSourcePath(source)}) contains internal package source text`,
          });
        } else if (!source) {
          findings.push({
            code: 'internal-source-body',
            detail: `${label} sourcesContent[${index}] contains internal package source text`,
          });
        }
      }
    });
  }
  return findings;
}

/** Extract every `sourceMappingURL` reference from JS/CSS text (line and block comment forms). */
export function extractSourceMappingReferences(text) {
  const references = [];
  const linePattern = /\/\/#\s*sourceMappingURL=([^\s\r\n*]+)/g;
  const blockPattern = /\/\*#\s*sourceMappingURL=([^*]+?)\s*\*\//g;
  for (const pattern of [linePattern, blockPattern]) {
    for (const match of String(text ?? '').matchAll(pattern)) {
      const url = (match[1] ?? '').trim();
      if (url) references.push(url);
    }
  }
  return references;
}

/** Decode a `data:` source-map URL into a parsed map object. */
export function decodeDataMapUrl(url) {
  const match = /^data:([^,]*),(.*)$/s.exec(url);
  if (!match) throw new Error('sourceMappingURL is not a data URL');
  const mediaType = match[1] ?? '';
  const payload = match[2] ?? '';
  const text = mediaType.includes(';base64')
    ? Buffer.from(payload, 'base64').toString('utf8')
    : decodeURIComponent(payload);
  return JSON.parse(text);
}

/** Recursively list files under `directory` as `{ absolute, rel }` with POSIX rel paths. */
export function listFiles(directory) {
  const root = path.resolve(directory);
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (entry.isFile()) {
        files.push({ absolute, rel: path.relative(root, absolute).split(path.sep).join('/') });
      }
    }
  };
  if (existsSync(root) && statSync(root).isDirectory()) walk(root);
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

/** Repository root inferred from this module's location (`scripts/` is one level below it). */
export function defaultRepositoryRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

function writeDiagnosticsReadme(diagnosticsDir) {
  const readme = [
    '# Local DiffBeacon web source-map diagnostics',
    '',
    'This directory is generated by `vite build` through `scripts/web-source-boundary.mjs`.',
    'It is deliberately outside the Pages upload tree (`dist/`) and is git-ignored.',
    '',
    '- `maps/` holds the complete, unmodified source maps from the same build that wrote `dist/`.',
    '  They contain `client/src` page code **and** the private `packages/core` engine coordinates.',
    '- `manifest.json` binds each shipped script and its public map in `dist/assets` to the exact',
    '  complete diagnostic map by SHA-256.',
    '',
    'Use these maps only for local debugging/symbolication of the shipped scripts. Never copy a map',
    'from here into `dist/`: `scripts/pages-public-gate.mjs` fails the Pages upload when the',
    'artifact contains a same-build complete local map, referenced or not.',
    '',
    'The maps in `dist/assets` are the public maps: internal-package segments and source bodies are',
    'removed, while `client/src` positions still resolve to their exact repository file, line and',
    'column.',
    '',
  ].join('\n');
  writeFileSync(path.join(diagnosticsDir, 'README.md'), `${readme}\n`, 'utf8');
}

/**
 * Perform the public/diagnostic map split for one completed build output directory.
 *
 * Every `.map` under `outDir` is replaced in place by its sanitized public counterpart; the exact
 * original bytes are preserved under `diagnosticsDir/maps/<same relative path>` and recorded in
 * `manifest.json`. The emitted scripts and their `sourceMappingURL` comments are untouched, so
 * both maps describe byte-identical shipped scripts.
 */
export function preparePublicSourceMaps({
  outDir,
  repositoryRoot = defaultRepositoryRoot(),
  diagnosticsDir,
  basePath = '/',
}) {
  const outputRoot = path.resolve(outDir);
  if (!existsSync(outputRoot) || !statSync(outputRoot).isDirectory()) {
    throw new Error(`web source-boundary: build output directory does not exist: ${outDir}`);
  }
  const diagRoot = path.resolve(diagnosticsDir || path.join(repositoryRoot, DEFAULT_DIAG_DIRNAME));

  rmSync(diagRoot, { recursive: true, force: true });
  mkdirSync(path.join(diagRoot, 'maps'), { recursive: true });

  const mapFiles = listFiles(outputRoot).filter((file) => file.rel.endsWith('.map'));
  if (mapFiles.length === 0) {
    throw new Error('web source-boundary: build emitted no .map files; cannot split source maps');
  }

  const entries = [];
  for (const mapFile of mapFiles) {
    const originalBytes = readFileSync(mapFile.absolute);
    const originalText = originalBytes.toString('utf8');
    const originalMap = JSON.parse(originalText);

    const diagnosticRel = path.posix.join('maps', mapFile.rel);
    const diagnosticAbsolute = path.join(diagRoot, diagnosticRel);
    mkdirSync(path.dirname(diagnosticAbsolute), { recursive: true });
    writeFileSync(diagnosticAbsolute, originalBytes);

    const { map: publicMap, removedSourceCount } = sanitizeSourceMap(originalMap);
    const publicBytes = `${JSON.stringify(publicMap)}`;
    writeFileSync(mapFile.absolute, publicBytes, 'utf8');

    const scriptRel = mapFile.rel.slice(0, -'.map'.length);
    const scriptAbsolute = path.join(outputRoot, scriptRel);
    const scriptExists = existsSync(scriptAbsolute) && statSync(scriptAbsolute).isFile();

    entries.push({
      script: scriptRel,
      scriptSha256: scriptExists ? sha256File(scriptAbsolute) : null,
      publicMap: mapFile.rel,
      publicMapSha256: sha256(publicBytes),
      diagnosticMap: diagnosticRel,
      diagnosticMapSha256: sha256(originalBytes),
      removedInternalSources: removedSourceCount,
    });
  }

  entries.sort((a, b) => a.publicMap.localeCompare(b.publicMap));
  const buildId = sha256(
    JSON.stringify(
      entries.map((entry) => [
        entry.script,
        entry.scriptSha256,
        entry.publicMapSha256,
        entry.diagnosticMapSha256,
      ]),
    ),
  );

  const manifest = {
    schemaVersion: SOURCE_BOUNDARY_SCHEMA_VERSION,
    tool: 'scripts/web-source-boundary.mjs',
    basePath,
    buildId,
    entries,
  };
  writeFileSync(
    path.join(diagRoot, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  writeDiagnosticsReadme(diagRoot);

  return manifest;
}

/**
 * Vite plugin: run the split after Rollup has written the production bundle. The plugin is inert
 * in the dev server because `writeBundle` only runs for builds.
 */
export function diffbeaconSourceBoundary(options = {}) {
  const repositoryRoot = options.repositoryRoot ?? defaultRepositoryRoot();
  let resolvedOutDir = null;
  let resolvedBase = '/';
  let sourcemapEnabled = false;

  return {
    name: 'diffbeacon-public-source-map-boundary',
    configResolved(config) {
      resolvedOutDir = path.resolve(config.root, config.build.outDir);
      resolvedBase = typeof config.base === 'string' && config.base.length > 0 ? config.base : '/';
      sourcemapEnabled = Boolean(config.build.sourcemap);
    },
    writeBundle() {
      if (!sourcemapEnabled || resolvedOutDir === null) return;
      const diagnosticsDir = process.env.DIFFBEACON_SOURCE_DIAG_DIR || undefined;
      const effectiveDiagDir = path.resolve(
        diagnosticsDir || path.join(repositoryRoot, DEFAULT_DIAG_DIRNAME),
      );
      const manifest = preparePublicSourceMaps({
        outDir: resolvedOutDir,
        repositoryRoot,
        ...(diagnosticsDir ? { diagnosticsDir } : {}),
        basePath: resolvedBase,
      });
      const removed = manifest.entries.reduce(
        (total, entry) => total + entry.removedInternalSources,
        0,
      );
      const outLabel = path.relative(repositoryRoot, resolvedOutDir) || resolvedOutDir;
      const diagLabel = path.relative(repositoryRoot, effectiveDiagDir) || effectiveDiagDir;
      console.log(
        `source-map boundary: ${manifest.entries.length} public map(s) sanitized in ${outLabel}; ` +
          `${removed} internal source(s) withheld; complete diagnostics written to ${diagLabel}/`,
      );
    },
  };
}
