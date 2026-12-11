#!/usr/bin/env node
/**
 * Fail-closed gate for the GitHub Pages upload (`actions/upload-pages-artifact` with `path: dist`).
 *
 * It audits the exact directory the Pages action uploads and rejects:
 *
 * - any standalone or inline source map that names or embeds the private `diffbeacon-core`
 *   package (source paths, `sourcesContent` bodies, or stable internal fingerprints);
 * - a sourceMappingURL the shipped scripts/CSS follow to a map outside the upload tree or to a
 *   map that is not the sanitized public map from this build;
 * - an unreferenced extra `.map` (or any file) whose bytes match a complete same-build local
 *   diagnostic map recorded in `.source-diagnostics/manifest.json`;
 * - a missing or external homepage/script/style/icon reference;
 * - a manifest whose script/public-map/diagnostic-map hashes no longer bind the same build.
 *
 * The gate is browser-free and is also imported by `tests/stage18.pages-source-boundary.test.ts`.
 * It prints findings as `FAIL <code> <file>: <detail>` and exits non-zero on any error.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  auditSourceMap,
  decodeDataMapUrl,
  defaultRepositoryRoot,
  extractSourceMappingReferences,
  listFiles,
  sha256,
  textNamesInternalBoundary,
} from './web-source-boundary.mjs';

const HTML_REF_PATTERN = /(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function normalizeBase(basePath) {
  if (!basePath || basePath === '/') return '/';
  return basePath.endsWith('/') ? basePath : `${basePath}/`;
}

/**
 * Resolve an HTML/Script reference against the site base into a path inside the upload root.
 * Returns `{ rel, absolute }` for local references, or an error code for external/escaping refs.
 */
function resolveSiteReference(reference, root, baseNorm) {
  const withoutFragment = reference.split('#')[0]?.split('?')[0] ?? '';
  if (withoutFragment === '') return { rel: '', absolute: null, empty: true };
  if (/^https?:\/\//i.test(withoutFragment) || withoutFragment.startsWith('//')) {
    return { error: 'external-reference', detail: `reference leaves the local site: ${reference}` };
  }
  let urlPath = withoutFragment;
  if (urlPath.startsWith('data:')) {
    return {
      error: 'data-reference',
      detail: `unexpected data URL in document reference: ${reference.slice(0, 48)}`,
    };
  }
  if (urlPath.startsWith(baseNorm)) {
    urlPath = urlPath.slice(baseNorm.length);
  } else if (urlPath.startsWith('/')) {
    urlPath = urlPath.slice(1);
  }
  const rel = decodeURIComponent(urlPath).replaceAll('\\', '/');
  const absolute = path.resolve(root, rel);
  const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (absolute !== root && !absolute.startsWith(rootWithSep)) {
    return {
      error: 'reference-outside-upload-root',
      detail: `${reference} resolves outside ${root}`,
    };
  }
  return { rel: rel.split(path.sep).join('/'), absolute };
}

/**
 * Resolve a `sourceMappingURL` from a shipped asset to a path inside the upload root. Bare
 * relative URLs resolve next to the referencing asset (Vite writes the map basename); absolute
 * URLs are interpreted against the site base first and then the upload root.
 */
function resolveMapUrl(url, referencingAbsolute, root, baseNorm) {
  const clean = url.split('?')[0]?.split('#')[0] ?? url;
  let absolute;
  if (clean.startsWith('/')) {
    const stripped = clean.startsWith(baseNorm)
      ? clean.slice(baseNorm.length)
      : clean.replace(/^\//, '');
    absolute = path.resolve(root, decodeURIComponent(stripped).replaceAll('\\', '/'));
  } else {
    absolute = path.resolve(
      path.dirname(referencingAbsolute),
      decodeURIComponent(clean).replaceAll('\\', '/'),
    );
  }
  const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const inside = absolute === root || absolute.startsWith(rootWithSep);
  return { absolute, rel: path.relative(root, absolute).split(path.sep).join('/'), inside };
}

function readJsonIfMap(absolute) {
  const text = readFileSync(absolute, 'utf8');
  return { text, map: JSON.parse(text) };
}

/**
 * Audit one upload directory. Returns `{ errors, notes, manifest }`; the CLI turns errors into a
 * non-zero exit. Pure filesystem inspection, no network and no browser.
 */
export function auditUploadDirectory(directory, options = {}) {
  const root = path.resolve(directory);
  const repositoryRoot = options.repositoryRoot ?? defaultRepositoryRoot();
  const baseNorm = normalizeBase(options.basePath ?? process.env.BASE_PATH ?? '/');
  const diagnosticsDir = options.diagnosticsDir
    ? path.resolve(options.diagnosticsDir)
    : path.join(repositoryRoot, '.source-diagnostics');

  const errors = [];
  const notes = [];
  const addError = (code, detail, file) => errors.push({ code, detail, ...(file ? { file } : {}) });

  let files;
  try {
    files = listFiles(root);
  } catch (error) {
    throw new Error(
      `Pages boundary gate cannot read upload directory ${directory}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const byRel = new Map(files.map((file) => [file.rel, file]));

  // --- Required finished-site surface: homepage plus local script, style and icon. ----------
  const indexFile = byRel.get('index.html');
  if (!indexFile) {
    addError('missing-index-html', 'the upload tree has no index.html');
  } else {
    const html = readFileSync(indexFile.absolute, 'utf8');
    const references = [...html.matchAll(HTML_REF_PATTERN)].map(
      (match) => match[1] ?? match[2] ?? '',
    );
    if (references.length === 0)
      addError('missing-document-references', 'index.html declares no src/href assets');
    for (const reference of references) {
      const resolved = resolveSiteReference(reference, root, baseNorm);
      if (resolved.error) {
        addError(resolved.error, resolved.detail, 'index.html');
        continue;
      }
      if (resolved.empty) continue;
      if (!resolved.absolute || !byRel.has(resolved.rel)) {
        addError(
          'missing-referenced-asset',
          `index.html references ${reference} but ${resolved.rel} is absent from the upload`,
          'index.html',
        );
      }
    }
  }
  for (const [extension, label] of [
    ['.js', 'script'],
    ['.css', 'style'],
    ['.svg', 'icon'],
  ]) {
    if (!files.some((file) => file.rel.endsWith(extension))) {
      addError(`missing-${label}`, `the upload contains no ${label} file (${extension})`);
    }
  }

  // --- Every standalone map in the tree is audited, referenced or not. ---------------------
  const mapHashByRel = new Map();
  for (const file of files.filter((entry) => entry.rel.endsWith('.map'))) {
    const raw = readFileSync(file.absolute);
    mapHashByRel.set(file.rel, sha256(raw));
    let parsed;
    try {
      parsed = readJsonIfMap(file.absolute).map;
    } catch (error) {
      addError(
        'invalid-source-map',
        `could not parse ${file.rel}: ${error instanceof Error ? error.message : String(error)}`,
        file.rel,
      );
      continue;
    }
    for (const finding of auditSourceMap(parsed, file.rel)) {
      addError(finding.code, finding.detail, file.rel);
    }
    // Raw-text sweep catches paths/names in fields the structured audit does not model.
    if (textNamesInternalBoundary(raw.toString('utf8'))) {
      addError(
        'internal-boundary-text',
        `${file.rel} raw map text contains a diffbeacon-core path, name, or source fingerprint`,
        file.rel,
      );
    }
  }

  // --- Follow every sourceMappingURL the shipped scripts and styles actually carry. ---------
  const referencedMapRels = new Set();
  for (const file of files.filter((entry) => /\.(?:js|mjs|css)$/.test(entry.rel))) {
    const text = readFileSync(file.absolute, 'utf8');
    const urls = extractSourceMappingReferences(text);
    for (const url of urls) {
      if (url.startsWith('data:')) {
        try {
          const inlineMap = decodeDataMapUrl(url);
          for (const finding of auditSourceMap(inlineMap, `${file.rel}#inline-map`)) {
            addError(finding.code, finding.detail, file.rel);
          }
          if (textNamesInternalBoundary(url)) {
            addError(
              'internal-boundary-text',
              `${file.rel} embeds an inline map naming the internal package`,
              file.rel,
            );
          }
        } catch (error) {
          addError(
            'malformed-inline-map',
            `${file.rel} has an unreadable inline source map: ${error instanceof Error ? error.message : String(error)}`,
            file.rel,
          );
        }
        continue;
      }
      const resolvedMap = resolveMapUrl(url, file.absolute, root, baseNorm);
      if (!resolvedMap.inside) {
        addError(
          'map-reference-outside-upload-root',
          `${file.rel} sourceMappingURL ${url} escapes the upload tree`,
          file.rel,
        );
        continue;
      }
      const mapAbsolute = resolvedMap.absolute;
      const mapRel = resolvedMap.rel;
      if (!existsSync(mapAbsolute)) {
        addError(
          'referenced-map-missing',
          `${file.rel} references ${url} but the map is not in the upload`,
          file.rel,
        );
        continue;
      }
      referencedMapRels.add(mapRel);
      if (!mapRel.endsWith('.map')) {
        // A reference to a non-.map file is still inspected for embedded map JSON text.
        continue;
      }
      if (!mapHashByRel.has(mapRel)) {
        // The map is inside the tree but was not enumerated above (extension case); audit it now.
        try {
          const parsed = readJsonIfMap(mapAbsolute).map;
          for (const finding of auditSourceMap(parsed, mapRel))
            addError(finding.code, finding.detail, mapRel);
        } catch (error) {
          addError(
            'invalid-source-map',
            `could not parse referenced map ${mapRel}: ${error instanceof Error ? error.message : String(error)}`,
            mapRel,
          );
        }
      }
    }
  }

  // --- Same-build diagnostics manifest: hash binding and stray full-map detection. ----------
  const manifestPath = path.join(diagnosticsDir, 'manifest.json');
  let manifest = null;
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      addError(
        'invalid-diagnostics-manifest',
        `could not parse ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      manifest = null;
    }
  } else {
    notes.push(
      `no diagnostics manifest at ${path.relative(repositoryRoot, manifestPath) || manifestPath}; same-build hash cross-check skipped`,
    );
  }

  if (manifest && Array.isArray(manifest.entries)) {
    const diagnosticHashes = new Set(
      manifest.entries
        .map((entry) => entry.diagnosticMapSha256)
        .filter((hash) => typeof hash === 'string'),
    );
    // Any uploaded file whose bytes are a complete local diagnostic map from this build is a
    // failure even when nothing references it (the explicit Pages boundary rule).
    for (const file of files) {
      if (diagnosticHashes.has(sha256(readFileSync(file.absolute)))) {
        addError(
          'stray-local-diagnostic-map',
          `${file.rel} is a complete local diagnostic map from this build and must not be uploaded, referenced or not`,
          file.rel,
        );
      }
    }

    const publicMapHashes = new Map(
      manifest.entries.map((entry) => [entry.publicMap, entry.publicMapSha256]),
    );
    for (const entry of manifest.entries) {
      const scriptFile = byRel.get(entry.script);
      if (!scriptFile) {
        addError(
          'manifest-script-missing',
          `manifest script ${entry.script} is absent from the upload`,
          entry.script,
        );
      } else if (
        entry.scriptSha256 &&
        sha256(readFileSync(scriptFile.absolute)) !== entry.scriptSha256
      ) {
        addError(
          'manifest-script-mismatch',
          `${entry.script} bytes differ from the build the diagnostics describe`,
          entry.script,
        );
      }

      const publicMapFile = byRel.get(entry.publicMap);
      if (!publicMapFile) {
        addError(
          'manifest-public-map-missing',
          `manifest public map ${entry.publicMap} is absent from the upload`,
          entry.publicMap,
        );
      } else if (mapHashByRel.get(entry.publicMap) !== entry.publicMapSha256) {
        addError(
          'public-map-not-this-build',
          `${entry.publicMap} is not the sanitized public map produced by this build`,
          entry.publicMap,
        );
      }

      const diagnosticAbsolute = path.join(diagnosticsDir, entry.diagnosticMap);
      if (!existsSync(diagnosticAbsolute)) {
        addError(
          'diagnostic-map-missing',
          `local diagnostic ${entry.diagnosticMap} is missing from ${diagnosticsDir}`,
          entry.diagnosticMap,
        );
      } else if (sha256(readFileSync(diagnosticAbsolute)) !== entry.diagnosticMapSha256) {
        addError(
          'diagnostic-map-hash-mismatch',
          `${entry.diagnosticMap} does not match the manifest hash`,
          entry.diagnosticMap,
        );
      } else {
        try {
          const fullMap = JSON.parse(readFileSync(diagnosticAbsolute, 'utf8'));
          const complete =
            Array.isArray(fullMap.sources) &&
            fullMap.sources.some((source) => {
              // Local diagnostics must retain the internal package coordinates.
              return (
                String(source).includes('packages/core/') ||
                String(source).includes('diffbeacon-core')
              );
            });
          if (!complete) {
            addError(
              'diagnostic-map-not-complete',
              `${entry.diagnosticMap} no longer contains the internal package map it is meant to keep local`,
              entry.diagnosticMap,
            );
          }
        } catch (error) {
          addError(
            'invalid-diagnostic-map',
            `${entry.diagnosticMap} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
            entry.diagnosticMap,
          );
        }
      }
    }

    // A map reached through a script reference must be the public map this build delivered.
    for (const referenced of referencedMapRels) {
      if (
        publicMapHashes.has(referenced) &&
        mapHashByRel.get(referenced) !== publicMapHashes.get(referenced)
      ) {
        addError(
          'referenced-map-not-public-build',
          `${referenced} is referenced by a shipped script but is not this build's public map`,
          referenced,
        );
      }
    }
  }

  // Extension sanity: the finished site must not carry unexpected map-adjacent debug payloads.
  for (const file of files) {
    if (file.rel.endsWith('.map') && !file.rel.startsWith('assets/')) {
      notes.push(`map outside assets directory: ${file.rel}`);
    }
  }

  return { errors, notes, manifest };
}

function parseArgs(argv) {
  const positional = [];
  const options = {
    basePath: process.env.BASE_PATH ?? '/',
    diagnosticsDir: undefined,
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--base' || arg === '--base-path') {
      options.basePath = argv[index + 1] ?? '/';
      index += 1;
    } else if (arg === '--diagnostics') {
      options.diagnosticsDir = argv[index + 1];
      index += 1;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg.startsWith('--base=')) {
      options.basePath = arg.slice('--base='.length);
    } else if (arg.startsWith('--diagnostics=')) {
      options.diagnosticsDir = arg.slice('--diagnostics='.length);
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    }
  }
  return { positional, options };
}

function main() {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const uploadDirectory = path.resolve(positional[0] ?? path.join(defaultRepositoryRoot(), 'dist'));
  const result = auditUploadDirectory(uploadDirectory, options);

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const error of result.errors) {
      console.error(`FAIL ${error.code}${error.file ? ` ${error.file}` : ''}: ${error.detail}`);
    }
    for (const note of result.notes) console.log(`note: ${note}`);
    console.log(
      `Pages public boundary gate for ${path.relative(process.cwd(), uploadDirectory) || uploadDirectory}: ` +
        `${result.errors.length} error(s), ${result.notes.length} note(s)`,
    );
  }
  process.exitCode = result.errors.length === 0 ? 0 : 1;
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
