# Figuring Commercial License

Applies to `packages/edge-editor/` and `templates/cloudflare-self-host/` as a
commercial alternative to GNU AGPL-3.0.

## Tiers (https://figuring.dev/pricing)

| Tier | Pricing | Coverage | Key Entitlements |
| --- | --- | --- | --- |
| **Site Pass** | **$79 / year** | 1 production client site | AGPL-3.0 exemption, full white-label (`client.com/owner`, badge removed, custom studio branding), client edit-scope locks (`allowedIds` / `lockedPaths`), zero-refactor Next.js & Astro handoff |
| **Studio License** | **$149 one-time** *(Early Bird, reg. $249)* | Up to 10 production client sites | Everything in Site Pass, lifetime v1.x updates, unlimited internal staging/preview environments for covered client sites |

## Zero Lock-in & Offline Verification Guarantee

1. **100% Offline Verification**: Every commercial license is an Ed25519-signed
   cryptographic token (`FIG-1.<payload>.<signature>`) verified strictly offline
   against the embedded public key in `packages/engine/src/license.ts`.
2. **Zero Phone-Home / Zero Kill Switches**: Self-hosted deployments never call
   a Figuring license server at runtime. Your deployed Cloudflare Worker keeps
   running even if `figuring.dev` is unreachable.
3. **Code Ownership**: All website source code, copy, and Git commits remain
   100% yours (and your clients'). You may remove Figuring at any time with zero
   runtime residue.

## Questions & Custom Enterprise Terms

Purchase directly at https://figuring.dev/pricing or contact `hello@figuring.dev`.
