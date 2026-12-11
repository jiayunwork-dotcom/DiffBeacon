/**
 * Stage 18: the Pages source-map boundary.
 *
 * The fix is a build-time split (scripts/web-source-boundary.mjs, wired into vite.config.ts)
 * plus a fail-closed upload gate (scripts/pages-public-gate.mjs, wired into pages.yml). These
 * cases run no browser:
 *
 * - unit cases prove the VLQ filter removes internal-package segments/names/content while keeping
 *   exact client coordinates on a generated line shared with core segments;
 * - gate unit cases prove the upload audit rejects leaked maps, inline maps, external refs and
 *   missing assets;
 * - one real `vite build` into a temporary directory exercises the exact production path with
 *   BASE_PATH=/DiffBeacon/, then checks the delivered public map and the same-build local
 *   diagnostics with an independent source-map consumer;
 * - the Pages workflow contract is asserted so the upload step can never bypass the gate;
 * - the repository sample diff is analyzed by the same core engine the bundle embeds.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TraceMap, eachMapping, originalPositionFor } from '@jridgewell/trace-mapping';
import { describe, expect, it, vi } from 'vitest';
import { analyzeDiff } from '../packages/core/src/index.js';
import { auditUploadDirectory } from '../scripts/pages-public-gate.mjs';
import {
  auditSourceMap,
  decodeMappings,
  encodeMappings,
  isInternalSource,
  sanitizeSourceMap,
  sha256,
  type SourceMapSegment,
  type SourceMapV3,
} from '../scripts/web-source-boundary.mjs';

vi.setConfig({ testTimeout: 120_000 });

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const viteBin = path.join(repository, 'node_modules', 'vite', 'bin', 'vite.js');
const gateCli = path.join(repository, 'scripts', 'pages-public-gate.mjs');
const sampleDiff = readFileSync(
  path.join(repository, 'docs', 'examples', 'attention-map-sample.diff'),
  'utf8',
);

/** A synthetic map whose first generated line interleaves core and client segments. */
function syntheticMap(): SourceMapV3 {
  const lines: SourceMapSegment[][] = [
    [
      // gen 1:0 -> core analyze.ts raw line 10 (file line 11), internal name index 0
      [0, 1, 10, 0, 0],
      // gen 1:20 -> core analyze.ts raw line 11, column 4
      [20, 1, 11, 4],
      // gen 1:40 -> client Home.tsx raw line 4 (file line 5), column 2, page name index 1
      [40, 0, 4, 2, 1],
      // gen 1:60 -> react index
      [60, 2, 0, 0],
    ],
    [
      // gen 2:0 -> client Home.tsx raw line 9 (file line 10)
      [0, 0, 9, 0, 1],
    ],
  ];
  return {
    version: 3,
    file: 'app.js',
    sources: [
      'client/src/pages/Home.tsx',
      'packages/core/src/analyze.ts',
      'node_modules/react/index.js',
    ],
    sourcesContent: [
      'export function pageHandler() {\n  return CLIENT_PAGE_BODY_MARKER;\n}\n',
      'export const CORE_INTERNAL_BODY_MARKER = 1;\n',
      'export default React;\n',
    ],
    names: ['internalCoreSymbol', 'pageHandler'],
    mappings: encodeMappings(lines),
    x_google_ignoreList: [2],
  };
}

describe('source boundary predicates', () => {
  it('recognizes the private core package across separator and package-name shapes', () => {
    expect(isInternalSource('packages/core/src/parser.ts')).toBe(true);
    expect(isInternalSource('packages\\core\\src\\parser.ts')).toBe(true);
    expect(isInternalSource('diffbeacon-core/dist/index.js')).toBe(true);
    expect(isInternalSource('client/src/pages/Home.tsx')).toBe(false);
    expect(isInternalSource('node_modules/react/index.js')).toBe(false);
    expect(isInternalSource('')).toBe(false);
  });
});

describe('sanitizeSourceMap', () => {
  it('removes internal sources, bodies, names, segments and reindexes the rest exactly', () => {
    const original = syntheticMap();
    const originalTracer = new TraceMap(original as never);
    // The synthetic full map really does locate the internal segment first.
    expect(originalPositionFor(originalTracer, { line: 1, column: 0 })).toMatchObject({
      source: 'packages/core/src/analyze.ts',
      line: 11,
      column: 0,
      name: 'internalCoreSymbol',
    });

    const result = sanitizeSourceMap(original);
    const pub = result.map;
    expect(result.removedSourceCount).toBe(1);
    expect(pub.sources).toEqual(['client/src/pages/Home.tsx', 'node_modules/react/index.js']);
    expect(pub.names).toEqual(['pageHandler']);
    expect(pub.sourcesContent?.[0]).toContain('CLIENT_PAGE_BODY_MARKER');
    expect(pub.sourcesContent?.[1]).toBe('export default React;\n');

    const serialized = JSON.stringify(pub);
    expect(serialized).not.toContain('packages/core');
    expect(serialized).not.toContain('diffbeacon-core');
    expect(serialized).not.toContain('CORE_INTERNAL_BODY_MARKER');
    expect(serialized).not.toContain('internalCoreSymbol');
    // The DevTools ignore list index for react (old 2) is remapped to new index 1.
    expect(pub.x_google_ignoreList).toEqual([1]);

    // The re-encoded mappings decode to segments with valid new source indices only.
    const decoded = decodeMappings(pub.mappings);
    const publicSourceCount = pub.sources.length;
    for (const line of decoded) {
      for (const segment of line) {
        if (segment.length >= 4) expect(segment[1]).toBeLessThan(publicSourceCount);
      }
    }

    const pubTracer = new TraceMap(pub as never);
    // The client segment sharing generated line 1 with the core segments keeps exact coords/name.
    expect(originalPositionFor(pubTracer, { line: 1, column: 40 })).toEqual({
      source: 'client/src/pages/Home.tsx',
      line: 5,
      column: 2,
      name: 'pageHandler',
    });
    // The second generated line's client segment is preserved as well.
    expect(originalPositionFor(pubTracer, { line: 2, column: 0 })).toMatchObject({
      source: 'client/src/pages/Home.tsx',
      line: 10,
      column: 0,
      name: 'pageHandler',
    });

    // Exact columns that only existed as core segments no longer have any segment at them.
    const firstLine = decoded[0] ?? [];
    expect(firstLine.some((segment) => segment[0] === 0)).toBe(false);
    expect(firstLine.some((segment) => segment[0] === 20)).toBe(false);
    // Greatest-lower-bound lookup before the first surviving segment yields no coordinates.
    expect(originalPositionFor(pubTracer, { line: 1, column: 0 }).source).toBeNull();
    expect(originalPositionFor(pubTracer, { line: 1, column: 20 }).source).toBeNull();
    // The core column region must never resolve to the removed package under any lookup bias.
    const atCore = originalPositionFor(pubTracer, { line: 1, column: 25 });
    expect(atCore.source).toBeNull();
    expect(isInternalSource(atCore.source ?? '')).toBe(false);
  });

  it('audits a full map as leaking and a sanitized map as clean', () => {
    const fullFindings = auditSourceMap(syntheticMap(), 'synthetic-full.map');
    expect(fullFindings.some((finding) => finding.code === 'internal-source-path')).toBe(true);
    const clean = sanitizeSourceMap(syntheticMap()).map;
    expect(auditSourceMap(clean, 'synthetic-public.map')).toEqual([]);
  });
});

describe('pages-public-gate directory audit (browser-free fixtures)', () => {
  function writeCleanSite(root: string): string {
    mkdirSync(path.join(root, 'assets'), { recursive: true });
    writeFileSync(
      path.join(root, 'index.html'),
      '<!doctype html><html><head>' +
        '<link rel="icon" type="image/svg+xml" href="/App/assets/favicon.svg" />' +
        '<link rel="stylesheet" href="/App/assets/app.css" />' +
        '</head><body><div id="root"></div>' +
        '<script type="module" src="/App/assets/app.js"></script></body></html>',
      'utf8',
    );
    writeFileSync(
      path.join(root, 'assets', 'app.js'),
      'console.log("app");\n//# sourceMappingURL=app.js.map\n',
      'utf8',
    );
    writeFileSync(path.join(root, 'assets', 'app.css'), '.app{color:red}\n', 'utf8');
    writeFileSync(
      path.join(root, 'assets', 'favicon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n',
      'utf8',
    );
    writeFileSync(
      path.join(root, 'assets', 'app.js.map'),
      JSON.stringify(sanitizeSourceMap(syntheticMap()).map),
      'utf8',
    );
    return root;
  }

  it('passes a complete public site whose referenced map is sanitized', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'diffbeacon-gate-clean-'));
    try {
      writeCleanSite(root);
      const result = auditUploadDirectory(root, {
        basePath: '/App/',
        diagnosticsDir: path.join(root, 'no-diagnostics-here'),
      });
      expect(result.errors, result.errors.map((e) => `${e.code}:${e.detail}`).join('\n')).toEqual(
        [],
      );
      expect(result.notes.some((note) => note.includes('manifest'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails on an unreferenced standalone map carrying the internal package', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'diffbeacon-gate-stray-'));
    try {
      writeCleanSite(root);
      writeFileSync(
        path.join(root, 'assets', 'unreferenced-full.map'),
        JSON.stringify(syntheticMap()),
        'utf8',
      );
      const result = auditUploadDirectory(root, { basePath: '/App/' });
      const codes = result.errors.map((error) => error.code);
      expect(codes).toContain('internal-source-path');
      expect(codes).toContain('internal-boundary-text');
      expect(result.errors.some((error) => error.file === 'assets/unreferenced-full.map')).toBe(
        true,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails on an inline data-URL map that embeds internal source', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'diffbeacon-gate-inline-'));
    try {
      writeCleanSite(root);
      const fullJson = JSON.stringify(syntheticMap());
      const dataUrl = `data:application/json;base64,${Buffer.from(fullJson, 'utf8').toString('base64')}`;
      writeFileSync(
        path.join(root, 'assets', 'inline.js'),
        `//# sourceMappingURL=${dataUrl}\n`,
        'utf8',
      );
      const result = auditUploadDirectory(root, { basePath: '/App/' });
      expect(result.errors.some((error) => error.code === 'internal-source-path')).toBe(true);
      expect(result.errors.some((error) => error.file === 'assets/inline.js')).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails on external and missing document references', () => {
    const external = mkdtempSync(path.join(tmpdir(), 'diffbeacon-gate-external-'));
    try {
      writeCleanSite(external);
      writeFileSync(
        path.join(external, 'index.html'),
        '<script src="https://example.invalid/app.js"></script>',
        'utf8',
      );
      const result = auditUploadDirectory(external, { basePath: '/App/' });
      expect(result.errors.some((error) => error.code === 'external-reference')).toBe(true);
    } finally {
      rmSync(external, { recursive: true, force: true });
    }

    const missing = mkdtempSync(path.join(tmpdir(), 'diffbeacon-gate-missing-'));
    try {
      writeCleanSite(missing);
      writeFileSync(
        path.join(missing, 'index.html'),
        '<script src="/App/assets/does-not-exist.js"></script>',
        'utf8',
      );
      const result = auditUploadDirectory(missing, { basePath: '/App/' });
      expect(result.errors.some((error) => error.code === 'missing-referenced-asset')).toBe(true);
    } finally {
      rmSync(missing, { recursive: true, force: true });
    }
  });
});

describe('the real /DiffBeacon/ build produces a public dist and matching local diagnostics', () => {
  const work = mkdtempSync(path.join(tmpdir(), 'diffbeacon-stage18-build-'));
  const distDir = path.join(work, 'dist');
  const diagDir = path.join(work, 'diagnostics');

  it('builds through the repository vite config with the boundary plugin', () => {
    const result = spawnSync(
      process.execPath,
      [viteBin, 'build', '--outDir', distDir, '--emptyOutDir'],
      {
        cwd: repository,
        encoding: 'utf8',
        env: {
          ...process.env,
          BASE_PATH: '/DiffBeacon/',
          NODE_ENV: 'production',
          DIFFBEACON_SOURCE_DIAG_DIR: diagDir,
        },
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    expect(result.status, `vite build failed:\n${result.stderr.slice(-3000)}`).toBe(0);
    expect(existsSync(path.join(distDir, 'index.html'))).toBe(true);
    expect(existsSync(path.join(diagDir, 'manifest.json'))).toBe(true);
  });

  it('ships the homepage with local script, style and icon references under /DiffBeacon/', () => {
    const html = readFileSync(path.join(distDir, 'index.html'), 'utf8');
    const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1] ?? '');
    expect(refs.length).toBeGreaterThanOrEqual(3);
    for (const reference of refs) {
      expect(reference.startsWith('/DiffBeacon/'), reference).toBe(true);
      const rel = reference.slice('/DiffBeacon/'.length).split('?')[0] ?? '';
      expect(existsSync(path.join(distDir, rel)), `${reference} -> ${rel}`).toBe(true);
    }
    expect(refs.some((ref) => ref.endsWith('.js'))).toBe(true);
    expect(refs.some((ref) => ref.endsWith('.css'))).toBe(true);
    expect(refs.some((ref) => ref.endsWith('.svg'))).toBe(true);
  });

  it('passes the Pages gate CLI on the clean build', () => {
    const result = spawnSync(
      process.execPath,
      [gateCli, distDir, '--base', '/DiffBeacon/', '--diagnostics', diagDir],
      { encoding: 'utf8', cwd: repository },
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('0 error(s)');
  });

  it('binds the sanitized public map and the complete diagnostic map to the same script bytes', () => {
    const manifest = JSON.parse(readFileSync(path.join(diagDir, 'manifest.json'), 'utf8')) as {
      basePath: string;
      entries: Array<{
        script: string;
        scriptSha256: string | null;
        publicMap: string;
        publicMapSha256: string;
        diagnosticMap: string;
        diagnosticMapSha256: string;
      }>;
    };
    expect(manifest.basePath).toBe('/DiffBeacon/');
    expect(manifest.entries).toHaveLength(1);
    const entry = manifest.entries[0];
    expect(entry).toBeDefined();
    if (!entry) throw new Error('manifest entry missing');

    expect(sha256(readFileSync(path.join(distDir, entry.script)))).toBe(entry.scriptSha256);
    expect(sha256(readFileSync(path.join(distDir, entry.publicMap)))).toBe(entry.publicMapSha256);
    expect(sha256(readFileSync(path.join(diagDir, entry.diagnosticMap)))).toBe(
      entry.diagnosticMapSha256,
    );

    const publicMap = JSON.parse(
      readFileSync(path.join(distDir, entry.publicMap), 'utf8'),
    ) as SourceMapV3;
    const fullMap = JSON.parse(
      readFileSync(path.join(diagDir, entry.diagnosticMap), 'utf8'),
    ) as SourceMapV3;

    expect(auditSourceMap(publicMap, entry.publicMap)).toEqual([]);
    expect(publicMap.sources.some((source) => isInternalSource(source))).toBe(false);
    const publicRaw = readFileSync(path.join(distDir, entry.publicMap), 'utf8');
    expect(publicRaw).not.toContain('packages/core/');
    expect(publicRaw).not.toContain('diffbeacon-core');

    expect(fullMap.sources.filter((source) => source.startsWith('packages/core/'))).toHaveLength(7);
    expect(
      auditSourceMap(fullMap, entry.diagnosticMap).some((f) => f.code === 'internal-source-path'),
    ).toBe(true);
    // The shipped script still references exactly the public map by basename.
    const script = readFileSync(path.join(distDir, entry.script), 'utf8');
    expect(script).toContain(`//# sourceMappingURL=${path.basename(entry.publicMap)}`);
  });

  it('resolves client positions exactly in the public map and withholds core coordinates', () => {
    const manifest = JSON.parse(readFileSync(path.join(diagDir, 'manifest.json'), 'utf8')) as {
      entries: Array<{ publicMap: string; diagnosticMap: string }>;
    };
    const entry = manifest.entries[0];
    if (!entry) throw new Error('manifest entry missing');
    const fullTracer = new TraceMap(
      JSON.parse(readFileSync(path.join(diagDir, entry.diagnosticMap), 'utf8')) as never,
    );
    const publicTracer = new TraceMap(
      JSON.parse(readFileSync(path.join(distDir, entry.publicMap), 'utf8')) as never,
    );

    let clientSegments = 0;
    let coreSegments = 0;
    const coreGeneratedLines = new Set<number>();
    const failures: string[] = [];
    const clientAnchors: Array<{ generatedLine: number; generatedColumn: number }> = [];
    const coreAnchors: Array<{ generatedLine: number; generatedColumn: number; source: string }> =
      [];
    const firstCoreOnLine = new Map<number, { column: number; source: string }>();

    eachMapping(fullTracer, (mapping) => {
      if (!mapping.source) return;
      const publicQuery = originalPositionFor(publicTracer, {
        line: mapping.generatedLine,
        column: mapping.generatedColumn,
      });
      const fullQuery = originalPositionFor(fullTracer, {
        line: mapping.generatedLine,
        column: mapping.generatedColumn,
      });

      if (mapping.source.startsWith('client/')) {
        clientSegments += 1;
        if (
          publicQuery.source !== mapping.source ||
          publicQuery.line !== mapping.originalLine ||
          publicQuery.column !== mapping.originalColumn
        ) {
          failures.push(
            `client coordinate moved at gen ${mapping.generatedLine}:${mapping.generatedColumn}: ` +
              `${mapping.source} ${mapping.originalLine}:${mapping.originalColumn} -> ${JSON.stringify(publicQuery)}`,
          );
        }
        if (
          mapping.source === 'client/src/pages/Home.tsx' &&
          mapping.originalLine === 401 &&
          mapping.originalColumn === 4
        ) {
          clientAnchors.push({
            generatedLine: mapping.generatedLine,
            generatedColumn: mapping.generatedColumn,
          });
        }
      }

      if (mapping.source.startsWith('packages/core/')) {
        coreSegments += 1;
        coreGeneratedLines.add(mapping.generatedLine);
        if (!firstCoreOnLine.has(mapping.generatedLine)) {
          firstCoreOnLine.set(mapping.generatedLine, {
            column: mapping.generatedColumn,
            source: mapping.source,
          });
        }
        if (fullQuery.source !== mapping.source || fullQuery.line !== mapping.originalLine) {
          failures.push(`diagnostic map failed to round-trip core ${mapping.source}`);
        }
        if (publicQuery.source && isInternalSource(publicQuery.source)) {
          failures.push(
            `public map leaks core coordinate at gen ${mapping.generatedLine}:${mapping.generatedColumn}: ${JSON.stringify(publicQuery)}`,
          );
        }
        if (mapping.source === 'packages/core/src/analyze.ts' && mapping.originalLine === 28) {
          coreAnchors.push({
            generatedLine: mapping.generatedLine,
            generatedColumn: mapping.generatedColumn,
            source: mapping.source,
          });
        }
      }
    });

    expect(failures, failures.join('\n')).toEqual([]);
    expect(clientSegments).toBeGreaterThan(2000);
    expect(coreSegments).toBeGreaterThan(1000);

    // The minified bundle places core and page code on shared generated lines; find one.
    const publicDecoded = decodeMappings(
      (JSON.parse(readFileSync(path.join(distDir, entry.publicMap), 'utf8')) as SourceMapV3)
        .mappings,
    );
    let sharedLine = -1;
    for (const line of coreGeneratedLines) {
      let hasClient = false;
      eachMapping(fullTracer, (mapping) => {
        if (mapping.generatedLine === line && mapping.source?.startsWith('client/'))
          hasClient = true;
      });
      if (hasClient) {
        sharedLine = line;
        break;
      }
    }
    expect(
      sharedLine,
      'the real bundle should share a generated line between core and client code',
    ).toBeGreaterThan(0);

    // On the shared line, the exact core segment columns are absent from the public mapping data.
    const publicLineSegments = publicDecoded[sharedLine - 1] ?? [];
    const coreProbe = firstCoreOnLine.get(sharedLine);
    expect(coreProbe).toBeDefined();
    if (coreProbe) {
      expect(publicLineSegments.some((segment) => segment[0] === coreProbe.column)).toBe(false);
      const queried = originalPositionFor(publicTracer, {
        line: sharedLine,
        column: coreProbe.column,
      });
      expect(queried.source === null || !isInternalSource(queried.source)).toBe(true);
    }

    // Stable, human-meaningful anchors from the task statement's own coordinate model.
    const clientAnchor = clientAnchors[0];
    expect(clientAnchor).toBeDefined();
    if (clientAnchor) {
      const position = { line: clientAnchor.generatedLine, column: clientAnchor.generatedColumn };
      expect(originalPositionFor(publicTracer, position)).toEqual({
        source: 'client/src/pages/Home.tsx',
        line: 401,
        column: 4,
        name: null,
      });
      expect(originalPositionFor(fullTracer, position).source).toBe('client/src/pages/Home.tsx');
    }
    const coreAnchor = coreAnchors[0];
    expect(coreAnchor).toBeDefined();
    if (coreAnchor) {
      const position = { line: coreAnchor.generatedLine, column: coreAnchor.generatedColumn };
      expect(originalPositionFor(fullTracer, position)).toMatchObject({
        source: 'packages/core/src/analyze.ts',
        line: 28,
      });
      const publicCoreQuery = originalPositionFor(publicTracer, position);
      expect(publicCoreQuery.source === null || !isInternalSource(publicCoreQuery.source)).toBe(
        true,
      );
    }
  });

  it('makes the Pages gate fail when an unreferenced same-build full map is added to dist', () => {
    const manifest = JSON.parse(readFileSync(path.join(diagDir, 'manifest.json'), 'utf8')) as {
      entries: Array<{ diagnosticMap: string }>;
    };
    const entry = manifest.entries[0];
    if (!entry) throw new Error('manifest entry missing');
    const stray = path.join(distDir, 'assets', 'zz-local-full-map.map');
    writeFileSync(stray, readFileSync(path.join(diagDir, entry.diagnosticMap)));
    try {
      const result = spawnSync(
        process.execPath,
        [gateCli, distDir, '--base', '/DiffBeacon/', '--diagnostics', diagDir],
        { encoding: 'utf8', cwd: repository },
      );
      expect(result.status, 'the gate must reject the stray complete local map').toBe(1);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toMatch(/stray-local-diagnostic-map|internal-source-path/);
      expect(output).toContain('zz-local-full-map.map');
    } finally {
      rmSync(stray, { force: true });
    }
    // The clean tree is green again after removing the stray copy.
    const restored = spawnSync(
      process.execPath,
      [gateCli, distDir, '--base', '/DiffBeacon/', '--diagnostics', diagDir],
      { encoding: 'utf8', cwd: repository },
    );
    expect(restored.status, `${restored.stdout}\n${restored.stderr}`).toBe(0);
  });

  it('analyzes the repository attention-map-sample.diff with the bundled engine contract', () => {
    const report = analyzeDiff(sampleDiff);
    expect(report.summary.diagnostics).toBe(0);
    expect(report.summary.changedFiles).toBe(4);
    expect(report.summary.additions).toBe(16);
    expect(report.summary.deletions).toBe(5);
    expect(report.summary.generatedFiles).toBe(0);
    // The sample drives the same surface ordering the deployed page was measured with.
    expect(report.reviewOrder.map((item) => item.surface)).toEqual([
      'auth-access',
      'runtime',
      'dependencies',
    ]);
  });
});

describe('Pages workflow keeps the original upload action behind the boundary gate', () => {
  const workflow = readFileSync(path.join(repository, '.github', 'workflows', 'pages.yml'), 'utf8');

  it('runs the gate on dist with the repository base before uploading', () => {
    expect(workflow).toContain(
      'BASE_PATH="/${{ github.event.repository.name }}/" npm run build:web',
    );
    const gateIndex = workflow.indexOf('node scripts/pages-public-gate.mjs dist --base');
    const uploadIndex = workflow.indexOf('actions/upload-pages-artifact@');
    expect(gateIndex).toBeGreaterThan(-1);
    expect(uploadIndex).toBeGreaterThan(gateIndex);
    expect(workflow).toMatch(/name: Upload the built site[\s\S]*?path: dist/);
  });

  it('wires the split plugin into the command the task runs', () => {
    const viteConfig = readFileSync(path.join(repository, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain("from './scripts/web-source-boundary.mjs'");
    expect(viteConfig).toContain('diffbeaconSourceBoundary({ repositoryRoot: root })');
    expect(viteConfig).toContain("process.env.BASE_PATH ?? '/'");
  });
});
