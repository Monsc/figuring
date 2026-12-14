import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { hashPassphrase } from '../worker/auth.ts';
import type { Env } from '../worker/env.ts';
import { createFiguringWorkerHandler } from '../worker/handler.ts';
import { MemoryD1Database, MemoryGitHubClient, MemoryLiveVerifier } from '../worker/testing.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');

function signTestEd25519License(payload: Record<string, unknown>): {
  publicKeySpki: string;
  licenseKey: string;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeySpki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `FIG-1.${payloadB64}`;
  const sigB64 = crypto.sign(null, Buffer.from(signingInput, 'utf8'), privateKey).toString('base64url');
  return { publicKeySpki, licenseKey: `${signingInput}.${sigB64}` };
}

describe('@figuring/edge-editor (AGPL-3.0 / Commercial) — Self-Hosted Cloudflare Worker', () => {
  it('1. Enforces 401 visitor isolation, CSRF protection, PBKDF2 auth, Null Test publish, CAS commit, and AGPL vs White-Label Ed25519 entitlement', async () => {
    const siteCopyRel = 'src/data/siteCopy.ts';
    const siteCopySource = fs.readFileSync(path.join(PKG_ROOT, siteCopyRel), 'utf8');
    const db = new MemoryD1Database();
    const github = new MemoryGitHubClient(
      {
        [siteCopyRel]: siteCopySource,
        '.figuring/ledger.json': '[]\n',
      },
      'main',
    );
    github.autoCompleteWorkflows = true;
    const verifier = new MemoryLiveVerifier(github);

    const ownerEmail = 'owner@example.com';
    const passphrase = 'test-passphrase-optical-glass';
    const passwordHash = await hashPassphrase(passphrase);

    const env: Env = {
      DB: db,
      ASSETS: {
        fetch: async () => new Response('<html><body>static</body></html>', { status: 200 }),
      },
      FIGURING_SITE_ID: 'selfhost-demo',
      FIGURING_PRODUCTION_ORIGIN: 'https://example.com',
      FIGURING_GITHUB_REPO: 'example/site',
      FIGURING_GITHUB_BRANCH: 'main',
      FIGURING_DEPLOY_WORKFLOW: 'deploy-figuring.yml',
      FIGURING_OWNER_EMAIL: ownerEmail,
      FIGURING_OWNER_PASSWORD_HASH: passwordHash,
      FIGURING_SESSION_SECRET: '0123456789abcdef0123456789abcdef',
      FIGURING_GITHUB_TOKEN: 'test_token_unused_by_memory_client',
    };

    const handler = createFiguringWorkerHandler({
      db,
      github,
      verifier,
      allowLocalhostVerification: false,
    });

    // 1. Visitor auth isolation & Free/AGPL attribution badge
    const meVisitor = await handler.fetch(new Request('https://example.com/api/figuring/auth/me'), env);
    assert.equal(meVisitor.status, 200);
    const meVisitorJson = (await meVisitor.json()) as {
      authenticated: boolean;
      branding: { studioName: string; attributionBadgeRequired: boolean; attributionBadgeHref: string };
    };
    assert.equal(meVisitorJson.authenticated, false);
    assert.equal(meVisitorJson.branding.studioName, 'Figuring');
    assert.equal(meVisitorJson.branding.attributionBadgeRequired, true);
    assert.equal(meVisitorJson.branding.attributionBadgeHref, 'https://figuring.dev/?ref=badge');

    const unauthDraft = await handler.fetch(new Request('https://example.com/api/figuring/draft'), env);
    assert.equal(unauthDraft.status, 401);

    // 2. CSRF rejection on cross-origin login
    const csrfRes = await handler.fetch(
      new Request('https://example.com/api/figuring/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ email: ownerEmail, passphrase }),
      }),
      env,
    );
    assert.equal(csrfRes.status, 403);

    // 3. Valid owner sign-in -> HttpOnly cookie
    const loginRes = await handler.fetch(
      new Request('https://example.com/api/figuring/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' },
        body: JSON.stringify({ email: ownerEmail, passphrase }),
      }),
      env,
    );
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('Set-Cookie') ?? '';
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookie = setCookie.split(';')[0];

    // 4. Sanitized manifest never leaks filePath
    const manifestRes = await handler.fetch(
      new Request('https://example.com/api/figuring/manifest', {
        headers: { Cookie: cookie, Origin: 'https://example.com' },
      }),
      env,
    );
    assert.equal(manifestRes.status, 200);
    const manifestJson = (await manifestRes.json()) as {
      baseSha: string;
      entries: Record<string, { elementId: string; filePath?: string }>;
    };
    assert.ok(Object.keys(manifestJson.entries).length >= 2);
    assert.equal(manifestJson.entries['en.heroTitle']?.filePath, undefined);

    // 5. Publish CAS commit -> Poll -> Verified Published
    const edits = [
      {
        elementId: 'en.heroTitle',
        oldValue: 'AI did the rough grind. Now finish the glass.',
        newValue: 'Ground by hand, committed to Git.',
      },
    ];
    const pubRes = await handler.fetch(
      new Request('https://example.com/api/figuring/releases/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: 'https://example.com' },
        body: JSON.stringify({
          baseSha: manifestJson.baseSha,
          edits,
          idempotencyKey: 'idem_oss_pub_1',
          summary: 'Polish hero title',
        }),
      }),
      env,
    );
    assert.equal(pubRes.status, 201);
    const pubJson = (await pubRes.json()) as { release: { releaseId: string; commitSha: string } };
    assert.ok(pubJson.release.commitSha);
    assert.match(github.getHeadCommit('main').files.get(siteCopyRel) ?? '', /Ground by hand, committed to Git./);

    // Poll release -> verifies live buildSha -> Published
    const pollRes = await handler.fetch(
      new Request(`https://example.com/api/figuring/releases/${pubJson.release.releaseId}`, {
        headers: { Cookie: cookie, Origin: 'https://example.com' },
      }),
      env,
    );
    assert.equal(pollRes.status, 200);
    const pollJson = (await pollRes.json()) as { release: { state: string } };
    assert.equal(pollJson.release.state, 'Published');

    // 6. Valid Commercial Ed25519 License unlocks white-label offline without network
    const { publicKeySpki, licenseKey } = signTestEd25519License({
      licId: 'lic_edge_wl_1',
      tier: 'studio_lifetime',
      email: 'studio@example.dev',
      maxSites: 10,
      whiteLabel: true,
      issuedAt: '2026-12-14T00:00:00.000Z',
    });
    const wlHandler = createFiguringWorkerHandler({
      db,
      github,
      verifier,
      siteConfig: {
        version: 1,
        siteId: 'selfhost-demo',
        siteName: 'Self-Host Demo',
        productionOrigin: 'https://example.com',
        defaultBranch: 'main',
        ledgerPath: '.figuring/ledger.json',
        branding: { studioName: 'Polaris Optical Studio', hideFiguringBadge: true },
        editor: { routePath: '/studio' },
        sources: [{ kind: 'ts-object-copy', filePath: siteCopyRel, exportNames: ['SITE_COPY'], stripExportName: true }],
      },
    });
    const wlMe = await wlHandler.fetch(
      new Request('https://example.com/api/figuring/auth/me', {
        headers: { Cookie: cookie, Origin: 'https://example.com' },
      }),
      {
        ...env,
        FIGURING_LICENSE_KEY: licenseKey,
        FIGURING_LICENSE_PUBLIC_KEY: publicKeySpki,
      },
    );
    assert.equal(wlMe.status, 200);
    const wlJson = (await wlMe.json()) as {
      authenticated: boolean;
      entitlement: { licensed: boolean; studioName: string; attributionBadgeRequired: boolean; routePath: string };
    };
    assert.equal(wlJson.authenticated, true);
    assert.equal(wlJson.entitlement.licensed, true);
    assert.equal(wlJson.entitlement.studioName, 'Polaris Optical Studio');
    assert.equal(wlJson.entitlement.attributionBadgeRequired, false);
    assert.equal(wlJson.entitlement.routePath, '/studio');
  });
});
