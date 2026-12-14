/**
 * Minimal, zero-dependency Cloudflare Workers runtime interfaces for Figuring.
 * Keeps the Worker bundle free of extra npm type packages and Node globals.
 */

export interface D1Meta {
  duration?: number;
  changes?: number;
  last_row_id?: number;
  rows_read?: number;
  rows_written?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: D1Meta;
  error?: string;
}

export interface D1ExecResult {
  count: number;
  duration: number;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec?(query: string): Promise<D1ExecResult>;
}

export interface Fetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;

  // Non-secret site & GitHub configuration (wrangler.jsonc vars)
  FIGURING_SITE_ID?: string;
  FIGURING_PRODUCTION_ORIGIN?: string;
  FIGURING_GITHUB_REPO?: string;
  FIGURING_GITHUB_BRANCH?: string;
  FIGURING_DEPLOY_WORKFLOW?: string;
  FIGURING_BUILD_SHA?: string;

  // Owner & GitHub Secrets configured via `wrangler secret put` (never committed to Git)
  FIGURING_OWNER_EMAIL?: string;
  FIGURING_OWNER_PASSWORD_HASH?: string;
  FIGURING_SESSION_SECRET?: string;
  FIGURING_GITHUB_TOKEN?: string;

  // Offline Ed25519 License Key Verification
  FIGURING_LICENSE_KEY?: string;
  FIGURING_LICENSE_PUBLIC_KEY?: string;
}
