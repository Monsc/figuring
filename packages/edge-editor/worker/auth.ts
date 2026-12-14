import { sha256Hex } from '@figuring/engine/edge';
import type { D1Database } from './env.ts';

export const SESSION_COOKIE_NAME = 'figuring_session';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
export const PBKDF2_DEFAULT_ITERATIONS = 100_000;
export const PBKDF2_MIN_ITERATIONS = 10_000;
export const PBKDF2_MAX_ITERATIONS = 100_000; // Cloudflare Workers WebCrypto cap
export const LOGIN_RATE_LIMIT_MAX = 8;
export const LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

const encoder = new TextEncoder();

export interface AuthenticatedOwner {
  sessionId: string;
  ownerId: string;
  ownerEmail: string;
  expiresAt: string;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0) {
    return null;
  }
  if (!/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Constant-time byte comparison (no early exit on mismatching content).
 */
export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Constant-time comparison for arbitrary-length strings via fixed-size SHA-256 digests.
 */
export function constantTimeEqualText(a: string, b: string): boolean {
  const hashA = hexToBytes(sha256Hex(a));
  const hashB = hexToBytes(sha256Hex(b));
  if (!hashA || !hashB) return false;
  return constantTimeEqualBytes(hashA, hashB);
}

export function generateRandomHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function deriveOwnerId(email: string): string {
  return `owner_${sha256Hex(email.trim().toLowerCase()).slice(0, 16)}`;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Derives a PBKDF2-SHA256 passphrase hash in the canonical format:
 * `pbkdf2:sha256:<iterations>:<saltHex>:<hashHex>`
 */
export async function hashPassphrase(
  passphrase: string,
  saltHex?: string,
  iterations = PBKDF2_DEFAULT_ITERATIONS,
): Promise<string> {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Passphrase must be a non-empty string.');
  }
  if (!Number.isInteger(iterations) || iterations < PBKDF2_MIN_ITERATIONS || iterations > PBKDF2_MAX_ITERATIONS) {
    throw new Error(
      `PBKDF2 iterations must be an integer between ${PBKDF2_MIN_ITERATIONS} and ${PBKDF2_MAX_ITERATIONS}.`,
    );
  }
  const saltBytes = saltHex ? hexToBytes(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  if (!saltBytes || saltBytes.length < 8) {
    throw new Error('Salt must be valid hex of at least 8 bytes.');
  }

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(encoder.encode(passphrase)),
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(saltBytes),
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    256,
  );

  const derivedBytes = new Uint8Array(derivedBits);
  return `pbkdf2:sha256:${iterations}:${bytesToHex(saltBytes)}:${bytesToHex(derivedBytes)}`;
}

/**
 * Verifies a plaintext passphrase against a stored `pbkdf2:sha256:<iter>:<saltHex>:<hashHex>`
 * string using WebCrypto PBKDF2-SHA256 and constant-time byte comparison.
 */
export async function verifyPassphraseHash(passphrase: string, storedHash: string): Promise<boolean> {
  if (typeof passphrase !== 'string' || passphrase.length === 0 || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.trim().split(':');
  if (parts.length !== 5) {
    return false;
  }
  const [scheme, algo, iterStr, saltHex, expectedHashHex] = parts;
  if (scheme !== 'pbkdf2' || algo !== 'sha256') {
    return false;
  }
  if (!/^\d+$/.test(iterStr)) {
    return false;
  }
  const iterations = Number.parseInt(iterStr, 10);
  if (!Number.isInteger(iterations) || iterations < PBKDF2_MIN_ITERATIONS || iterations > PBKDF2_MAX_ITERATIONS) {
    return false;
  }

  const saltBytes = hexToBytes(saltHex);
  const expectedBytes = hexToBytes(expectedHashHex);
  if (!saltBytes || saltBytes.length < 8 || !expectedBytes || expectedBytes.length !== 32) {
    return false;
  }

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(encoder.encode(passphrase)),
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(saltBytes),
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    256,
  );

  return constantTimeEqualBytes(new Uint8Array(derivedBits), expectedBytes);
}

async function signSessionId(sessionId: string, secret: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(encoder.encode(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    toArrayBuffer(encoder.encode(`figuring-session:v1:${sessionId}`)),
  );
  return new Uint8Array(sig);
}

/**
 * Produces an HMAC-SHA256 signed session cookie value: `<sessionId>.<sigHex>`.
 */
export async function createSessionToken(sessionId: string, secret: string): Promise<string> {
  if (!sessionId || !secret) {
    throw new Error('Both sessionId and secret are required to sign a session token.');
  }
  const sig = await signSessionId(sessionId, secret);
  return `${sessionId}.${bytesToHex(sig)}`;
}

/**
 * Verifies `<sessionId>.<sigHex>` using constant-time byte comparison.
 * Returns the verified `sessionId` or `null`.
 */
export async function verifySessionToken(token: string, secret: string): Promise<string | null> {
  if (typeof token !== 'string' || !secret) {
    return null;
  }
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) {
    return null;
  }
  const sessionId = token.slice(0, dotIdx);
  const sigHex = token.slice(dotIdx + 1);
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(sessionId)) {
    return null;
  }
  const providedSig = hexToBytes(sigHex);
  if (!providedSig || providedSig.length !== 32) {
    return null;
  }
  const expectedSig = await signSessionId(sessionId, secret);
  return constantTimeEqualBytes(providedSig, expectedSig) ? sessionId : null;
}

export function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const segments = cookieHeader.split(';');
  for (const segment of segments) {
    const eq = segment.indexOf('=');
    if (eq === -1) continue;
    const key = segment.slice(0, eq).trim();
    if (key === name) {
      const value = segment.slice(eq + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

export function buildSessionCookie(
  token: string,
  requestUrl: URL,
  maxAgeSeconds = SESSION_TTL_SECONDS,
): string {
  const secureFlag = isLoopbackHostname(requestUrl.hostname) ? '' : '; Secure';
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secureFlag}`;
}

export function buildClearSessionCookie(requestUrl: URL): string {
  const secureFlag = isLoopbackHostname(requestUrl.hostname) ? '' : '; Secure';
  return `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureFlag}`;
}

/**
 * Strict CSRF guard for mutating API requests (`POST`, `PUT`, `DELETE`, `PATCH`).
 */
export function assertCsrfSafe(request: Request): { ok: true } | { ok: false; message: string } {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return { ok: true };
  }

  const fetchSite = request.headers.get('Sec-Fetch-Site')?.trim().toLowerCase();
  if (fetchSite === 'cross-site') {
    return { ok: false, message: 'Cross-site mutating requests are forbidden (Sec-Fetch-Site: cross-site).' };
  }

  const requestOrigin = new URL(request.url).origin;
  const originHeader = request.headers.get('Origin')?.trim();
  if (originHeader) {
    if (originHeader !== requestOrigin) {
      return {
        ok: false,
        message: `Origin header "${originHeader}" does not match request origin "${requestOrigin}".`,
      };
    }
    return { ok: true };
  }

  const refererHeader = request.headers.get('Referer')?.trim();
  if (refererHeader) {
    try {
      const refererOrigin = new URL(refererHeader).origin;
      if (refererOrigin !== requestOrigin) {
        return {
          ok: false,
          message: `Referer origin "${refererOrigin}" does not match request origin "${requestOrigin}".`,
        };
      }
    } catch {
      return { ok: false, message: 'Malformed Referer header.' };
    }
  }

  return { ok: true };
}

export function getClientIp(request: Request): string {
  const cfIp = request.headers.get('CF-Connecting-IP')?.trim();
  if (cfIp) return cfIp;
  const forwarded = request.headers.get('X-Forwarded-For')?.trim();
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return 'local';
}

export async function checkLoginRateLimit(
  db: D1Database,
  clientIp: string,
  nowMs: number,
): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
  const bucketKey = `login:${clientIp}`;
  const row = await db
    .prepare('SELECT window_start, count FROM rate_limits WHERE bucket_key = ?')
    .bind(bucketKey)
    .first<{ window_start: number; count: number }>();

  if (!row) {
    return { allowed: true };
  }

  const elapsed = nowMs - Number(row.window_start);
  if (elapsed >= LOGIN_RATE_LIMIT_WINDOW_MS) {
    return { allowed: true };
  }

  if (Number(row.count) >= LOGIN_RATE_LIMIT_MAX) {
    const retryAfterSeconds = Math.max(1, Math.ceil((LOGIN_RATE_LIMIT_WINDOW_MS - elapsed) / 1000));
    return { allowed: false, retryAfterSeconds };
  }

  return { allowed: true };
}

export async function recordLoginFailure(
  db: D1Database,
  clientIp: string,
  nowMs: number,
): Promise<void> {
  const bucketKey = `login:${clientIp}`;
  const row = await db
    .prepare('SELECT window_start, count FROM rate_limits WHERE bucket_key = ?')
    .bind(bucketKey)
    .first<{ window_start: number; count: number }>();

  if (!row || nowMs - Number(row.window_start) >= LOGIN_RATE_LIMIT_WINDOW_MS) {
    await db
      .prepare(
        `INSERT INTO rate_limits (bucket_key, window_start, count)
         VALUES (?, ?, 1)
         ON CONFLICT(bucket_key) DO UPDATE SET window_start = excluded.window_start, count = 1`,
      )
      .bind(bucketKey, nowMs)
      .run();
    return;
  }

  const nextCount = Number(row.count) + 1;
  await db
    .prepare('UPDATE rate_limits SET count = ? WHERE bucket_key = ?')
    .bind(nextCount, bucketKey)
    .run();
}

export async function clearLoginFailures(db: D1Database, clientIp: string): Promise<void> {
  const bucketKey = `login:${clientIp}`;
  await db.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind(bucketKey).run();
}

interface SessionRow {
  session_id: string;
  owner_id: string;
  owner_email: string;
  expires_at: string;
}

/**
 * Verifies the HttpOnly HMAC-signed session cookie AND confirms the session
 * still exists and is unexpired in D1 `sessions` (enabling immediate revocation).
 */
export async function authenticateRequest(
  request: Request,
  db: D1Database,
  sessionSecret: string | undefined,
  now: Date,
): Promise<AuthenticatedOwner | null> {
  if (!sessionSecret) {
    return null;
  }
  const cookieToken = parseCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
  if (!cookieToken) {
    return null;
  }
  const sessionId = await verifySessionToken(cookieToken, sessionSecret);
  if (!sessionId) {
    return null;
  }

  const row = await db
    .prepare('SELECT session_id, owner_id, owner_email, expires_at FROM sessions WHERE session_id = ?')
    .bind(sessionId)
    .first<SessionRow>();

  if (!row) {
    return null;
  }

  const expiresMs = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
    await db.prepare('DELETE FROM sessions WHERE session_id = ?').bind(sessionId).run();
    return null;
  }

  return {
    sessionId: row.session_id,
    ownerId: row.owner_id,
    ownerEmail: row.owner_email,
    expiresAt: row.expires_at,
  };
}
