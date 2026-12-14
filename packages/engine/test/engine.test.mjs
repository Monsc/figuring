import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_FIGURING_LICENSE_PUBLIC_KEY_SPKI,
  evaluateLicenseEntitlement,
  patchWildSourceBatch,
  scanWildSource,
  verifyLicenseKeyOffline,
} from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = path.resolve(__dirname, '..');
const CLI_BIN = path.join(ENGINE_ROOT, 'dist', 'cli.js');

function createTestSignedLicense(payload) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeySpki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `FIG-1.${payloadB64}`;
  const sigB64 = crypto.sign(null, Buffer.from(signingInput, 'utf8'), privateKey).toString('base64url');
  return { publicKeySpki, licenseKey: `${signingInput}.${sigB64}` };
}

describe('@figuring/engine (MIT) — Wild AST, CLI Firewall, Selfhost & Offline Verifier', () => {
  it('1. Scans raw Astro files extracting static nodes while skipping dynamic expressions', () => {
    const astroSource = `---
const price = '$149';
---
<main class="hero">
  <h1>Precision glass shaped by hand.</h1>
  <p>Built by AI, refined by humans.</p>
  <a href="/pricing">View pricing</a>
  <span>{price}</span>
</main>
`;
    const scanned = scanWildSource(astroSource, { filePath: 'src/pages/index.astro', mode: 'wild-astro' });
    assert.deepEqual(Array.from(scanned.editable.keys()), [
      'src/pages/index.astro::h1#1',
      'src/pages/index.astro::p#1',
      'src/pages/index.astro::a#1@href',
      'src/pages/index.astro::a#1',
    ]);
    assert.equal(scanned.skipped.length, 1);
    assert.equal(scanned.skipped[0].reasonCode, 'DYNAMIC_EXPRESSION');

    const patched = patchWildSourceBatch(
      astroSource,
      { edits: [{ id: 'src/pages/index.astro::h1#1', text: 'AI did the rough grind. Now finish the glass.' }] },
      { filePath: 'src/pages/index.astro', mode: 'wild-astro' },
    );
    assert.equal(
      patched.source,
      astroSource.replace('Precision glass shaped by hand.', 'AI did the rough grind. Now finish the glass.'),
    );
  });

  it('2. Scans raw Next.js App Router TSX files preserving dynamic expressions and formatting', () => {
    const tsxSource = `export default function Page({ count }: { count: number }) {
  return (
    <section>
      <h1>Ship client sites without CMS bloat.</h1>
      <img src="/mirror.svg" alt="Parabolic mirror diagram" />
      <p>{count > 0 ? \`\${count} active sites\` : 'No sites yet'}</p>
    </section>
  );
}
`;
    const scanned = scanWildSource(tsxSource, { filePath: 'app/page.tsx', mode: 'wild-tsx' });
    const texts = Array.from(scanned.editable.values()).map((e) => `${e.id}=${e.text}`);
    assert.ok(texts.includes('app/page.tsx::h1#1=Ship client sites without CMS bloat.'));
    assert.ok(texts.includes('app/page.tsx::img#1@src=/mirror.svg'));
    assert.ok(texts.includes('app/page.tsx::img#1@alt=Parabolic mirror diagram'));
    assert.ok(scanned.skipped.length >= 1);
  });

  it('3. Full CLI loop: init -> scan -> lock -> check PASS -> AI overwrite block (exit 1) -> selfhost scaffold', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'figuring-oss-engine-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src', 'pages'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ name: 'demo-astro', private: true, dependencies: { astro: '^5.0.0' } }, null, 2),
      );
      const astroFile = path.join(tmpDir, 'src', 'pages', 'index.astro');
      fs.writeFileSync(
        astroFile,
        `---
const price = '$149';
---
<main>
  <h1>Precision glass shaped by hand.</h1>
  <span>{price}</span>
</main>
`,
      );

      execFileSync(process.execPath, [CLI_BIN, 'init'], { cwd: tmpDir });
      execFileSync(process.execPath, [CLI_BIN, 'lock', '--all'], { cwd: tmpDir });
      const okCheck = execFileSync(process.execPath, [CLI_BIN, 'check'], { cwd: tmpDir, encoding: 'utf8' });
      assert.match(okCheck, /figuring check passed/);

      fs.writeFileSync(
        astroFile,
        fs.readFileSync(astroFile, 'utf8').replace('Precision glass shaped by hand.', 'Generic AI synergy headline.'),
      );
      const blocked = spawnSync(process.execPath, [CLI_BIN, 'check'], { cwd: tmpDir, encoding: 'utf8' });
      assert.equal(blocked.status, 1);
      assert.ok(
        (blocked.stdout + blocked.stderr).includes('[MODIFIED] src/pages/index.astro::h1#1'),
        'Expected blocked output to mention modified astro node',
      );

      const selfhostDry = execFileSync(
        process.execPath,
        [CLI_BIN, 'selfhost', '--domain', 'client.example.com', '--repo', 'acme/site', '--dry-run', '--json'],
        { cwd: tmpDir, encoding: 'utf8' },
      );
      const parsed = JSON.parse(selfhostDry);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.licenseMode, 'open_source_agpl');
      assert.equal(parsed.entitlement.routePath, '/owner');
      assert.equal(fs.existsSync(path.join(tmpDir, 'wrangler.jsonc')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('4. Offline Ed25519 verifier validates production SPKI key, accepts valid signatures, and rejects tampering', async () => {
    const spkiDer = Buffer.from(DEFAULT_FIGURING_LICENSE_PUBLIC_KEY_SPKI, 'base64url');
    assert.equal(spkiDer.length, 44);
    const pub = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
    assert.equal(pub.asymmetricKeyType, 'ed25519');

    const { publicKeySpki, licenseKey } = createTestSignedLicense({
      licId: 'lic_cleanroom_test',
      tier: 'studio_lifetime',
      email: 'studio@example.dev',
      maxSites: 10,
      whiteLabel: true,
      issuedAt: '2026-12-14T00:00:00.000Z',
    });

    const ok = await verifyLicenseKeyOffline(licenseKey, { publicKeySpki });
    assert.equal(ok.valid, true);
    assert.equal(ok.payload?.tier, 'studio_lifetime');

    const entPaid = await evaluateLicenseEntitlement(
      licenseKey,
      { branding: { studioName: 'Polaris Studio', hideFiguringBadge: true }, editor: { routePath: '/studio' } },
      { publicKeySpki },
    );
    assert.equal(entPaid.licensed, true);
    assert.equal(entPaid.attributionBadgeRequired, false);
    assert.equal(entPaid.routePath, '/studio');

    const entFree = await evaluateLicenseEntitlement(undefined, {
      branding: { studioName: 'Attempt', hideFiguringBadge: true },
      editor: { routePath: '/studio' },
    });
    assert.equal(entFree.licensed, false);
    assert.equal(entFree.attributionBadgeRequired, true);
    assert.equal(entFree.routePath, '/owner');

    const bad = await verifyLicenseKeyOffline(`${licenseKey.slice(0, -4)}AAAA`, { publicKeySpki });
    assert.equal(bad.valid, false);
  });
});
