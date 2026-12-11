import type { BoundaryManifest } from './web-source-boundary.mjs';

export interface PagesGateOptions {
  basePath?: string;
  diagnosticsDir?: string;
  repositoryRoot?: string;
  json?: boolean;
}

export interface PagesGateError {
  readonly code: string;
  readonly detail: string;
  readonly file?: string;
}

export interface PagesGateResult {
  readonly errors: PagesGateError[];
  readonly notes: string[];
  readonly manifest: BoundaryManifest | null;
}

/** Audit the exact directory the Pages upload action receives; returns all findings. */
export function auditUploadDirectory(
  directory: string,
  options?: PagesGateOptions,
): PagesGateResult;
