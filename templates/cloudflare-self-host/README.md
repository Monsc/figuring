# Cloudflare Free Tier + D1 Self-Host Template

Or generate these files automatically inside any Next.js / Astro repository:

```bash
npx figuring selfhost --domain client.example.com --repo owner/site
```

## 3-Step Deploy

1. `npx wrangler d1 create figuring-state` (paste `database_id` into `wrangler.jsonc`) and `npx wrangler d1 migrations apply figuring-state --remote`
2. Set Worker secrets via `npx wrangler secret put`:
   - `FIGURING_OWNER_EMAIL`
   - `FIGURING_OWNER_PASSWORD_HASH`
   - `FIGURING_SESSION_SECRET`
   - `FIGURING_GITHUB_TOKEN` (Fine-Grained PAT: `Contents: Read & write`, `Actions: Read-only`)
   - `FIGURING_LICENSE_KEY` *(optional: Site Pass / Studio License for white-label & AGPL-3.0 exemption)*
3. `npx wrangler deploy` → open `https://example.com/owner`
