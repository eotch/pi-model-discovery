# Security Policy

## Reporting a vulnerability

Please do not open a public issue for security vulnerabilities.

Report them privately via GitHub's
[private vulnerability reporting](https://github.com/eotch/pi-model-discovery/security/advisories/new).

## Scope notes

This extension:

- Fetches model lists and `/health` endpoints over HTTP(S) from user-configured
  URLs. Endpoint URLs are chosen by the user; the extension does not send
  requests to any hardcoded host at runtime.
- May store an API key in `~/.pi/agent/model-discovery.json`. That file is
  written with owner-only permissions (0600), and API keys support `$ENV_VAR`
  interpolation so secrets can stay out of the file entirely.
- Executes no shell commands and writes no files other than the config file
  above.

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x | ✅ |