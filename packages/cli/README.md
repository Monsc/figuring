# Figuring (`figuring`)

**AI did the rough grind. Now finish the glass.**

`figuring` is the open-source AI anti-overwrite copy firewall and deterministic AST refinement CLI for **Next.js App Router** (`.tsx` / `.jsx`) and **Astro** (`.astro`) repositories.

- **Stop Claude Code & Cursor from silently overwriting human-refined copy** using `.figuring/ledger.json` and `figuring check` in CI.
- **Zero-refactor scanning & lossless byte-exact patching**: operates directly on static JSX/HTML text nodes and safe attributes (`href`, `alt`, static `src`) while automatically locking/skipping dynamic expressions (`{expr}`, `${...}`, ternaries, `.map()` loops).
- **100% Offline Ed25519 License Verification**: zero phone-home telemetry, zero remote kill switches.

Learn more at **https://figuring.dev**.

---

## Quickstart

Initialize Figuring in any Next.js App Router or Astro repository:

```bash
npx figuring init && npx figuring check
```

`figuring init` automatically:
1. Detects your framework (`next` / `astro`) and generates `figuring.config.json`.
2. Creates `.figuring/ledger.json` to hash-lock human-approved copy.
3. Appends idempotent AI agent guardrails to `CLAUDE.md` and `.cursorrules`.
4. Optionally writes `.github/workflows/figuring-guard.yml` with `--with-workflow`.

---

## Commands

| Command | Description |
| --- | --- |
| `npx figuring init [--with-workflow]` | Auto-detect Next.js / Astro, write `figuring.config.json`, `.figuring/ledger.json`, and AI guardrails |
| `npx figuring selfhost [--domain ... --repo ...]` | Scaffold Cloudflare Free Tier + D1 self-host files (`wrangler.jsonc`, D1 migration, deploy workflow) & verify license offline |
| `npx figuring scan [--json]` | Inventory statically editable nodes vs. automatically skipped dynamic expressions |
| `npx figuring lock <id\|file\|--all>` | Hash-lock approved copy inside `.figuring/ledger.json` |
| `npx figuring unlock <id\|file\|--all>` | Explicitly unlock copy before intentional edits |
| `npx figuring patch <id> --text "..." [--lock]` | Apply a lossless byte-exact AST/source patch to one node |
| `npx figuring check` | Fail CI (exit 1) with exact `file:line` diffs if any locked copy was silently modified |
| `npx figuring guard [--with-workflow]` | Refresh `CLAUDE.md`, `.cursorrules`, and GitHub Actions workflow |
| `npx figuring license verify [key]` | Verify a Site Pass or Studio License Ed25519 key 100% offline |

---

## Self-Hosted Visual Editor (Cloudflare Free Tier + D1)

Scaffold a self-hosted `/owner` deployment in seconds:

```bash
npx figuring selfhost --domain client.example.com --repo owner/site
```

- **Source & Security Audit**: https://github.com/Monsc/figuring
- **Open Source (AGPL-3.0)**: Free personal/attributed self-hosting with the subtle `Figured with Figuring` badge inside `/owner`.
- **Commercial License (Site Pass $79/yr · Studio License $149 one-time)**: AGPL-3.0 commercial exemption, full white-label (`client.com/owner`), client edit-scope locks (`allowedIds` / `lockedPaths`), and 100% offline Ed25519 verification at **https://figuring.dev/pricing**.

## License

MIT © 2026 Figuring — Ground by hand, committed to Git.
