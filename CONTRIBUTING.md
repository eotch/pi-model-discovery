# Contributing

Thanks for your interest in improving pi-model-discovery!

## Development prerequisites

- **Node.js 23+** (the extension source is TypeScript executed natively by
  Node; no build step).

## Setup

```bash
git clone https://github.com/eotch/pi-model-discovery.git
cd pi-model-discovery
npm test
```

There are no runtime dependencies.

## Project layout

- `src/index.ts` — pi extension entry point (provider registration, commands,
  setup wizard). The only module that imports pi APIs.
- `src/config.ts` — config resolution (env > file > defaults). Pure module.
- `src/discovery.ts` — fetch + normalize `/v1/models`. Pure module.
- `scripts/smoke.ts` — CLI smoke test against a live endpoint.
- `test/` — node:test suites with mock HTTP servers and a fake pi API.

`config.ts` and `discovery.ts` deliberately have no pi imports so they can be
tested with plain node. Please keep that property.

## Running tests

```bash
npm test          # full suite
npm run test:ci   # enforces 100% line/branch/function coverage
npm run smoke     # live-endpoint smoke test (usage: node scripts/smoke.ts [url])
```

CI runs `npm run test:ci` on every push and pull request. **Coverage must stay
at 100%** — new branches need tests.

## Pull request guidelines

- Keep changes focused; one concern per PR.
- Add or update tests for any behavior change.
- Update `README.md` and `CHANGELOG.md` when user-visible behavior changes.
- Use version headings in `CHANGELOG.md` matching pi's format
  (`## [x.y.z]` or `## x.y.z - YYYY-MM-DD`).

## Commit style

Use clear, imperative commit messages ("Add ...", "Fix ..."). Squash-merge is
the preferred merge strategy.