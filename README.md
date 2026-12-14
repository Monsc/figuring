# Figuring

**AI did the rough grind. Now finish the glass.**

Figuring is an open-source **AI anti-overwrite copy firewall** (`.figuring/ledger.json`)
and **self-hosted ~33 KiB Cloudflare Worker visual editor** for **Next.js App Router**
and **Astro** websites.

- **Website & Browser Sandbox**: https://figuring.dev · https://figuring.dev/demo
- **npm CLI**: https://www.npmjs.com/package/figuring
- **Security & Threat Model**: [SECURITY.md](./SECURITY.md)

---

## The Two Problems Figuring Solves

1. **Silent AI copy overwrites**: You hand-polish headlines, pricing, and legal
   wording. Two days later, you ask Claude Code or Cursor to refactor Tailwind
   layout—and it quietly rewrites your approved copy back into generic filler.
2. **CMS schema bloat on client handoff**: You ship a clean Astro or Next.js site
   on Cloudflare Free Tier for $0, then the client asks how to change a headline.
   You shouldn't have to install WordPress or rewrite your repo into CMS schemas.

---

## 1. Quickstart: AI Anti-Overwrite Firewall (MIT, Free)

Run in any existing Next.js App Router or Astro repo—zero refactoring, 0 KB added
to visitor bundles:

```bash
npx figuring init
npx figuring scan
npx figuring lock --all
npx figuring check
```

- Scans raw `.tsx`, `.jsx`, and `.astro` files for unambiguous static text nodes
  and safe attributes (`href`, `alt`, `aria-label`, static `src`) at exact byte offsets.
- **Dynamic expressions are never guessed**: `{price}`, `${...}`, ternaries, and
  `.map()` loops are automatically skipped and locked read-only.
- Writes SHA-256 copy hashes to `.figuring/ledger.json` and appends concise
  guardrails to `CLAUDE.md` and `.cursorrules`.
- `npx figuring check` fails CI (exit `1`) with exact `file:line` diffs if an
  agent silently mutates locked copy while refactoring layout.

---

## 2. 3-Minute Self-Hosted Edge Editor (Cloudflare Free Tier + D1)

Scaffold `wrangler.jsonc`, D1 migration `0001_figuring_state.sql`, and GitHub
Actions deployment in one command:

```bash
npx figuring selfhost --domain client.example.com --repo owner/site
```

### Architecture

```text
  Normal Visitor ──▶ Cloudflare Static Assets (0 KB editor JS)
  Site Owner / Client ──▶ client.example.com/owner
                              │
                              ▼
                  @figuring/edge-editor (~33 KiB gzip Worker)
                    ├─ PBKDF2-SHA256 Auth + D1 Sessions & Drafts
                    ├─ Null Test: Byte-exact AST Unified Diff
                    ├─ Non-force GitHub CAS Commit (+ .figuring/ledger.json)
                    ├─ First Light: Live buildSha & Copy Verification
                    └─ 100% Offline Ed25519 License Check (Zero Phone-Home)
```

Audit every line of the Worker in [`packages/edge-editor/worker/`](./packages/edge-editor/worker/)
before granting a scoped GitHub PAT (`Contents: Read & write` + `Actions: Read-only`).

---

## Repository Layout & Dual License

| Path | Package | License | Purpose |
| --- | --- | --- | --- |
| `packages/engine/` | `@figuring/engine` | **MIT** | Deterministic AST & wild Next.js/Astro engine, ledger checker, offline Ed25519 verifier |
| `packages/cli/` | `figuring` | **MIT** | Standalone CLI (`init`, `selfhost`, `scan`, `lock`, `unlock`, `patch`, `check`, `guard`, `license verify`) |
| `packages/edge-editor/` | `@figuring/edge-editor` | **AGPL-3.0 / Commercial** | Auditable self-hosted Cloudflare Worker + D1 + Editor UI |
| `templates/cloudflare-self-host/` | — | **AGPL-3.0 / Commercial** | Drop-in Cloudflare Worker + D1 + GitHub Actions template |
| `examples/wild-astro/` & `examples/wild-next/` | — | **MIT** | Runnable zero-refactor Astro & Next.js demos |

### Dual-License Summary

- **Open Source ($0 — MIT CLI + AGPL-3.0 Self-Host)**: Use the MIT CLI anywhere
  for free, and self-host `@figuring/edge-editor` on your own Cloudflare Free
  Tier + D1 with the subtle `Figured with Figuring` badge inside `/owner`.
- **Site Pass ($79/year)** & **Studio License ($149 one-time Early Bird, up to 10 client sites)**:
  Commercial AGPL-3.0 exemption, full white-label (`client.com/owner`, badge
  removed, custom studio name), and client edit-scope locks (`allowedIds` /
  `lockedPaths`), unlocked 100% offline via Ed25519 key. See
  [LICENSE-COMMERCIAL.md](./LICENSE-COMMERCIAL.md) and https://figuring.dev/pricing.

---

## Local Development & Verification

```bash
npm ci
npm run typecheck
npm test
npm run deploy:dry-run --workspace=@figuring/edge-editor
```

## License

Dual-licensed under MIT (`packages/engine`, `packages/cli`, `examples`) and
GNU AGPL-3.0 / Commercial (`packages/edge-editor`, `templates`). See
[LICENSE](./LICENSE) and [LICENSE-COMMERCIAL.md](./LICENSE-COMMERCIAL.md).
