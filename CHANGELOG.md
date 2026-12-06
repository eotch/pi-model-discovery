# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this
project adheres to [Semantic Versioning](https://semver.org/). Pi shows these
entries to users under "Extension Updates" after package updates.

## [0.1.0] - 2025-12-06

### Added

- Initial release.
- Discover models from one or more OpenAI-compatible `/v1/models` endpoints
  and register them as selectable providers in pi.
- Live re-discovery via `refreshModels`.
- `/discover-models` command to re-fetch and report endpoint contents.
- `/model-discovery` setup wizard to add/remove endpoints, with probing and
  persistence to the global config file.
- Context window resolution: per-model fields, server `/health`
  `context_length`, config override, or a conservative 256K fallback.
- `$ENV_VAR` interpolation for API keys; config file written with 0600
  permissions.