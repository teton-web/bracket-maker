---
id: bm-4
title: Add GitHub Actions CI (install, lint, typecheck, unit tests, build)
status: in-review
priority: high
assignee: manager
lease_expires: ""
scope: .github/workflows/ci.yml on bun for pull requests to dev and main and pushes to dev, no secrets required, AGENTS.md commands
acceptance: Workflow runs bun install --frozen-lockfile, lint, typecheck, test:typecheck, test:unit and build with read-only permissions and no secrets; build passes locally with auth and database env unset
files:
  - .github/workflows/ci.yml
  - AGENTS.md
  - tests/unit/tooling.test.ts
commit: "0c20ecb05af9b6df08531a322337670a36bf846b"
reason: ""
---

There is no `.github/` directory, so nothing checks lint, types, unit tests or the production build on push. Add a bun-based workflow on pull requests to `dev` and `main` and on pushes to `dev`.

Done on local `dev`, not pushed. The workflow has not run on GitHub yet; it runs on the first push to `dev` or PR to `dev`/`main`.

- `.github/workflows/ci.yml`: ubuntu-latest, `actions/checkout@v4` (no persisted credentials), `oven-sh/setup-bun@v2` with bun 1.4.2 (local version), `actions/setup-node@v4` with Node 22 for the `next` CLI, then `bun install --frozen-lockfile`, `bun run lint`, `bun run typecheck`, `bun run test:typecheck`, `bun run test:unit`, `bun run build`. `permissions: contents: read`, concurrency with cancel-in-progress, `NEXT_TELEMETRY_DISABLED=1`, no secrets.
- Playwright e2e is not in CI: serial on CI (`workers: 1`) it is several minutes plus a browser download. Candidate follow-up as a separate job.
- AGENTS.md Commands lists lint, test typecheck, e2e and CI. `tests/unit/tooling.test.ts` pins the CI steps, read-only permissions, no `secrets.` references and `lint: eslint .`.

Verified locally:
- Clean export of HEAD (`git archive`, so no `.env*` files) run under `env -i HOME PATH NEXT_TELEMETRY_DISABLED=1`: frozen install, lint (0 errors, 1 warning), typecheck, test:typecheck, test:unit 58/58 and build all pass. In this checkout bun and Next both load `.env.local`/`.env.production.local`, so `env -i` alone would not prove the build needs no secrets.
