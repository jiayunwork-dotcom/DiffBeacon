import type { Plugin } from 'vite';

export const SOURCE_BOUNDARY_SCHEMA_VERSION: number;
export const DEFAULT_DIAG_DIRNAME: string;
export const INTERNAL_SOURCE_PREFIXES: string[];
export const INTERNAL_SOURCE_SEGMENTS: string[];
export const INTERNAL_SOURCE_FINGERPRINTS: string[];

export interface SourceBoundaryPluginOptions {
  repositoryRoot?: string;
  diagnosticsDir?: string;
}

export interface SourceMapFinding {
  readonly code: string;
  readonly detail: string;
}

/** Absolute raw segment shape used by the VLQ codec (original line is zero-based). */
export type SourceMapSegment =
  | [generatedColumn: number]
  | [generatedColumn: number, sourceIndex: number, originalLine: number, originalColumn: number]
  | [
      generatedColumn: number,
      sourceIndex: number,
      originalLine: number,
      originalColumn: number,
      nameIndex: number,
    ];

export interface SourceMapV3 {
  version?: number;
  file?: string;
  sourceRoot?: string;
  sources: string[];
  sourcesContent?: Array<string | null>;
  names?: string[];
  mappings: string;
  x_google_ignoreList?: number[];
  ignoreList?: number[];
  [key: string]: unknown;
}

export interface ListedFile {
  readonly absolute: string;
  readonly rel: string;
}

export interface BoundaryManifestEntry {
  readonly script: string;
  readonly scriptSha256: string | null;
  readonly publicMap: string;
  readonly publicMapSha256: string;
  readonly diagnosticMap: string;
  readonly diagnosticMapSha256: string;
  readonly removedInternalSources: number;
}

export interface BoundaryManifest {
  readonly schemaVersion: number;
  readonly tool: string;
  readonly basePath: string;
  readonly buildId: string;
  readonly entries: BoundaryManifestEntry[];
}

export interface PreparePublicSourceMapsOptions {
  outDir: string;
  repositoryRoot?: string;
  diagnosticsDir?: string;
  basePath?: string;
}

export interface SanitizeResult {
  readonly map: SourceMapV3;
  readonly removedSourceCount: number;
  readonly removedNameCount: number;
}

export function sha256(value: string | Buffer): string;
export function sha256File(absolutePath: string): string;
export function normalizeSourcePath(source: unknown): string;
export function isInternalSource(source: unknown): boolean;
export function textNamesInternalBoundary(text: string): boolean;
export function encodeVlq(value: number): string;
export function decodeMappings(mappings: string): SourceMapSegment[][];
export function encodeMappings(decodedLines: SourceMapSegment[][]): string;
export function sanitizeSourceMap(map: SourceMapV3): SanitizeResult;
export function auditSourceMap(map: unknown, label?: string): SourceMapFinding[];
export function extractSourceMappingReferences(text: string): string[];
export function decodeDataMapUrl(url: string): SourceMapV3;
export function listFiles(directory: string): ListedFile[];
export function defaultRepositoryRoot(): string;
export function preparePublicSourceMaps(options: PreparePublicSourceMapsOptions): BoundaryManifest;
export function diffbeaconSourceBoundary(options?: SourceBoundaryPluginOptions): Plugin;
