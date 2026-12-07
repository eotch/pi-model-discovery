# pi-model-discovery

[![CI](https://github.com/eotch/pi-model-discovery/actions/workflows/ci.yml/badge.svg)](https://github.com/eotch/pi-model-discovery/actions/workflows/ci.yml)
[![coverage](https://img.shields.io/badge/coverage-100%25-brightgreen)](https://github.com/eotch/pi-model-discovery/actions/workflows/ci.yml)

A [pi](https://pi.dev) extension that **automatically discovers models** from an
OpenAI-compatible `/v1/models` endpoint and registers them as selectable models
in pi's `/model` picker.

## How it works

1. On startup (async extension factory), the extension fetches `{url}/models`
   with a short timeout and registers a provider with the discovered models via
   `pi.registerProvider()`.
2. It implements `refreshModels`, so pi can re-discover live whenever the model
   list changes (e.g. after you load a new model on your inference server).
3. `/discover-models` re-fetches and reports what the endpoint currently serves.
4. If the server is down at startup, the provider is still registered (empty)
   and a warning is shown; discovery retries on refresh or via the command.

## Project layout

```
pi-model-discovery/
├── package.json        # pi package manifest (pi.extensions entry)
├── src/
│   ├── index.ts        # extension entry point (pi-specific wiring)
│   ├── config.ts       # config resolution: env > file > defaults (pure)
│   └── discovery.ts    # fetch + normalize /v1/models (pure, testable)
└── scripts/
    └── smoke.ts        # CLI smoke test against a live endpoint
```

`config.ts` and `discovery.ts` deliberately have no pi imports so they can be
tested with plain `node` (Node 23+ runs TypeScript natively).

## Configuration

Precedence: **env vars > config file > defaults**.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PI_MODEL_DISCOVERY_URL` | `http://host.docker.internal:8081/v1` | Base URL of the OpenAI-compatible API |
| `PI_MODEL_DISCOVERY_PROVIDER` | `discovered` | Provider id shown in the model picker |
| `PI_MODEL_DISCOVERY_API_KEY` | — | API key (overrides config file) |
| `PI_MODEL_DISCOVERY_TIMEOUT_MS` | `5000` | Startup discovery timeout |
| `PI_MODEL_DISCOVERY_CONFIG` | — | Explicit config file path |

### Config file

Looked up at `$PI_MODEL_DISCOVERY_CONFIG`, then `./.pi/model-discovery.json`
(project), then `~/.pi/agent/model-discovery.json` (global):

```json
{
  "url": "http://host.docker.internal:8081/v1",
  "providerName": "discovered",
  "providerDisplayName": "Discovered Models",
  "api": "openai-completions",
  "apiKey": "not-needed",
  "startupTimeoutMs": 5000,
  "defaults": {
    "maxTokens": 16384,
    "reasoning": false,
    "input": ["text"]
  }
}
```

`defaults` are used when the server's `/v1/models` response does not report
`context_window` / `max_tokens` (most OpenAI-compatible servers don't).

### API key secrets

`apiKey` (global or per-endpoint) may be a literal value or a `$ENV_VAR`
reference, e.g. `"$MY_SERVER_KEY"`. The reference is resolved from the
environment at load time; if the variable is unset, a warning is logged and
the default (`not-needed`) is used. The config file written by the setup
wizard is created with owner-only permissions (0600) since it may contain
secrets.

### Context window resolution

1. Per-model field from `/v1/models` (`context_window` / `context_length` / `n_ctx`)
2. Server-reported `context_length` from `/health` (e.g. mlx-engine exposes it there)
3. `defaults.contextWindow` override, else the built-in `FALLBACK_CONTEXT_WINDOW` (262144 = 256K)

The 256K fallback is conservative: the MLX server handled 800K-token prompts
but crashed past ~1M, so staying well under the ceiling avoids taking the
server down mid-session.

## Usage

### Quick test (no install)

```bash
# Verify discovery against the live endpoint
node scripts/smoke.ts

# List pi models with the extension loaded
pi --list-models -e ./src/index.ts

# Interactive session with the extension
pi -e ./src/index.ts
```

Then pick `discovered/<model-id>` in `/model`, or run `/discover-models`.

### Install (project-local)

Copy or symlink into the project's `.pi/extensions/`:

```bash
mkdir -p /path/to/project/.pi/extensions
ln -s /path/to/pi-model-discovery /path/to/project/.pi/extensions/model-discovery
```

### Install (global)

```bash
mkdir -p ~/.pi/agent/extensions
ln -s /path/to/pi-model-discovery ~/.pi/agent/extensions/model-discovery
```

The `package.json` `pi.extensions` field points pi at `./src/index.ts`.

## Notes & limitations

- The OpenAI `/v1/models` spec only guarantees `id`; the extension also picks
  up common extras (`context_window`, `context_length`, `n_ctx`, `max_tokens`,
  `name`, `reasoning`) when servers expose them.
- Discovered models are assumed **free** (zero cost) — appropriate for
  self-hosted servers.
- Context windows reported by servers are often wrong/absent; the extension
  falls back to 256K (or `defaults.contextWindow` if you set it). Tune it to
  your server's real limit — e.g. an MLX server that crashes past ~1M tokens
  should stay at or below the fallback.