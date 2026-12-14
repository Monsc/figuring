# Security & Threat Model

Figuring is built so you can audit every single line of the edge Worker before
granting it a GitHub Fine-Grained Personal Access Token (PAT).

## 1. Why the GitHub Token Stays Inside Your Own Cloudflare Worker

- Figuring does **not** operate a multi-tenant GitHub OAuth proxy over your
  repositories.
- Your GitHub token lives strictly as an encrypted Cloudflare Worker Secret
  (`FIGURING_GITHUB_TOKEN`) inside **your own** (or your client's own)
  Cloudflare account.
- **Minimum Required GitHub Fine-Grained PAT Scope**:
  - Target repository: **Only** the single website repository.
  - `Contents`: **Read and write** (to create non-force CAS commits).
  - `Actions`: **Read-only** (to poll deployment status for `buildSha` verification).
  - All other permissions: **No access**.

## 2. Zero Visitor Exposure (0 KB Isolation)

- Unauthenticated visitors never download the editor bundle (`OwnerWorkbench`)
  or receive repository paths.
- `GET /api/figuring/auth/me` returns `{ authenticated: false }` only; all
  editing, draft, preview, publish, and rollback routes fail closed with `401`.
- `GET /api/figuring/manifest` strips internal `filePath` metadata from client
  responses, and `PUT /api/figuring/draft` explicitly rejects any `filePath`
  override (`400 PATH_FORBIDDEN`).

## 3. Session, CSRF, Password, and Commit Protections

- **Passphrase Storage**: PBKDF2-SHA256 (`100,000` iterations, per-hash random
  salt, constant-time comparison). Plaintext passphrases are never stored.
- **Sessions**: Random 256-bit tokens stored in your D1 `sessions` table;
  `HttpOnly`, `SameSite=Strict`, `Secure` cookies; brute-force rate-limited
  in D1 (`429`).
- **CSRF Protection**: State-changing endpoints enforce same-origin `Origin` /
  `Referer` checks.
- **Non-Force Git CAS Commits**: Every publish uses `force: false` ref updates
  against the expected branch head SHA; concurrent edits return `409 Conflict`
  preserving both local and remote text side by side—never a silent overwrite.
- **SSRF Guard**: Live `buildSha` verification strictly enforces HTTPS and exact
  origin matching against `FIGURING_PRODUCTION_ORIGIN`.

## 4. 100% Offline Ed25519 License Verification

- Commercial license verification runs purely in-memory via Web Crypto Ed25519
  (`packages/engine/src/license.ts`) with zero outbound network calls.

## Reporting a Vulnerability

Please report security issues privately to `security@figuring.dev`. Do not open
public GitHub issues for unpatched security vulnerabilities.
