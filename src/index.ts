/**
 * pi-model-discovery
 *
 * Pi extension that automatically discovers models from one or more
 * OpenAI-compatible /v1/models endpoints and registers them as selectable
 * models in pi.
 *
 * Behavior:
 *  - On startup (async factory), fetches the model list from every configured
 *    endpoint (in parallel, short timeout) and registers one provider per
 *    endpoint with its discovered models.
 *  - Implements `refreshModels` per endpoint so pi can re-discover live at any
 *    time (model lists that change while Pi runs).
 *  - `/discover-models` re-fetches and reports what each endpoint serves.
 *  - `/model-discovery` runs a setup wizard: add or remove endpoints, probe
 *    them, and persist the list to the global config file.
 *  - If an endpoint is unreachable at startup, its provider is still registered
 *    (empty) and refreshModels will populate it once the server is back.
 *    Other endpoints are unaffected.
 *
 * Configuration: see src/config.ts (env vars > config file > defaults).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	globalConfigPath,
	loadConfig,
	saveConfig,
	type DiscoveryConfig,
	type EndpointConfig,
} from "./config.ts";
import { deriveProviderName, discoverModels, errorMessage, type DiscoveredModel } from "./discovery.ts";

function toProviderModels(models: DiscoveredModel[]) {
	return models.map((m) => ({
		id: m.id,
		name: m.name,
		reasoning: m.reasoning,
		input: m.input,
		cost: m.cost,
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
	}));
}

/** Common local inference endpoints offered by the setup wizard. */
const WELL_KNOWN_ENDPOINTS = [
	"http://host.docker.internal:8081/v1",
	"http://localhost:8081/v1",
	"http://localhost:1234/v1", // LM Studio
	"http://localhost:11434/v1", // Ollama
];

const CUSTOM_URL_OPTION = "Enter custom URL…";

export default async function (pi: ExtensionAPI) {
	// Mutable so the setup wizard can change endpoints without a /reload.
	let config: DiscoveryConfig = loadConfig();

	function endpointApiKey(endpoint: EndpointConfig): string {
		return endpoint.apiKey ?? config.apiKey;
	}

	function registerEndpoint(endpoint: EndpointConfig, models: DiscoveredModel[]) {
		pi.registerProvider(endpoint.name, {
			name: endpoint.displayName ?? endpoint.name,
			baseUrl: endpoint.url,
			apiKey: endpointApiKey(endpoint),
			api: config.api,
			models: toProviderModels(models),

			// Live re-discovery: pi calls this during model refresh.
			async refreshModels({ signal }) {
				return toProviderModels(
					await discoverModels(
						{
							url: endpoint.url,
							apiKey: endpointApiKey(endpoint),
							defaults: config.defaults,
							timeoutMs: config.startupTimeoutMs,
						},
						signal,
					),
				);
			},
		});
	}

	// Best-effort startup fetch per endpoint, in parallel. Never block pi
	// startup on a dead server: on failure we register an empty provider and
	// rely on refreshModels.
	const startupResults = await Promise.all(
		config.endpoints.map(async (endpoint) => {
			try {
				const models = await discoverModels({
					url: endpoint.url,
					apiKey: endpointApiKey(endpoint),
					defaults: config.defaults,
					timeoutMs: config.startupTimeoutMs,
				});
				return { endpoint, models, error: undefined as string | undefined };
			} catch (err) {
				return { endpoint, models: [] as DiscoveredModel[], error: errorMessage(err) };
			}
		}),
	);
	for (const result of startupResults) {
		registerEndpoint(result.endpoint, result.models);
	}

	pi.registerCommand("discover-models", {
		description: "Re-discover models from all configured endpoints",
		handler: async (_args, ctx) => {
			// Fetch all endpoints in parallel so dead servers don't serialize
			// the whole report (N × timeout worst case).
			const lines = await Promise.all(
				config.endpoints.map(async (endpoint) => {
					try {
						const models = await discoverModels({
							url: endpoint.url,
							apiKey: endpointApiKey(endpoint),
							defaults: config.defaults,
							timeoutMs: config.startupTimeoutMs,
						});
						if (models.length === 0) {
							return `${endpoint.name} (${endpoint.url}): no models found`;
						}
						return (
							`${endpoint.name} (${endpoint.url}): ${models.length} model(s)\n` +
							models.map((m) => `  - ${m.id} (ctx ${m.contextWindow}, out ${m.maxTokens})`).join("\n")
						);
					} catch (err) {
						return `${endpoint.name} (${endpoint.url}): FAILED — ${errorMessage(err)}`;
					}
				}),
			);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerCommand("model-discovery", {
		description: "Manage model discovery endpoints (wizard)",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("The setup wizard requires TUI or RPC mode", "error");
				return;
			}

			// Probe + confirm + register one new endpoint. Returns true on success.
			const addEndpoint = async (): Promise<boolean> => {
				const candidates = [...new Set([...config.endpoints.map((e) => e.url), ...WELL_KNOWN_ENDPOINTS])];
				const choice = await ctx.ui.select("Endpoint URL:", [...candidates, CUSTOM_URL_OPTION]);
				if (!choice) return false;

				let url = choice;
				if (choice === CUSTOM_URL_OPTION) {
					const entered = await ctx.ui.input("Endpoint URL", "http://host:port/v1");
					if (!entered?.trim()) return false;
					url = entered.trim();
				}

				// Reject URLs that are already configured (under any name).
				const existing = config.endpoints.find((e) => e.url === url);
				if (existing) {
					ctx.ui.notify(`${url} is already configured as "${existing.name}"`, "warning");
					return false;
				}

				ctx.ui.notify(`Probing ${url} ...`, "info");
				let models: DiscoveredModel[];
				try {
					models = await discoverModels({
						url,
						apiKey: config.apiKey,
						defaults: config.defaults,
						timeoutMs: 10000,
					});
				} catch (err) {
					ctx.ui.notify(`Probe failed: ${errorMessage(err)}`, "error");
					return false;
				}
				if (models.length === 0) {
					ctx.ui.notify(`${url} is reachable but lists no models`, "warning");
					return false;
				}

				// Derive a provider name from the URL host:port, deduplicated.
				let name = deriveProviderName(url);
				let candidate = name;
				let suffix = 2;
				while (config.endpoints.some((e) => e.name === candidate)) candidate = `${name}_${suffix++}`;
				name = candidate;

				const summary = models.map((m) => `  - ${m.id}${m.reasoning ? " (reasoning)" : ""}`).join("\n");
				const ok = await ctx.ui.confirm(
					"Add endpoint",
					`Add ${url} as provider "${name}" with ${models.length} model(s)?\n\n${summary}\n\nSaved to ${globalConfigPath()}`,
				);
				if (!ok) return false;

				config = {
					...config,
					endpoints: [...config.endpoints, { name, url }],
				};
				try {
					saveConfig(config);
				} catch (err) {
					ctx.ui.notify(`Failed to save config: ${errorMessage(err)}`, "error");
					return false;
				}

				registerEndpoint({ name, url }, models);
				ctx.ui.notify(`Added ${name}: ${models.length} model(s). Pick ${name}/<model> in /model.`, "info");
				return true;
			};

			const removeEndpoint = async (): Promise<boolean> => {
				if (config.endpoints.length === 0) {
					ctx.ui.notify("No endpoints configured", "warning");
					return false;
				}
				const choice = await ctx.ui.select(
					"Remove endpoint:",
					config.endpoints.map((e) => `${e.name} — ${e.url}`),
				);
				if (!choice) return false;
				const endpoint = config.endpoints.find((e) => `${e.name} — ${e.url}` === choice);
				if (!endpoint) return false;

				const ok = await ctx.ui.confirm(
					"Remove endpoint",
					`Remove ${endpoint.name} (${endpoint.url})?\n\nIts provider and models are removed from pi immediately.`,
				);
				if (!ok) return false;

				config = { ...config, endpoints: config.endpoints.filter((e) => e !== endpoint) };
				try {
					saveConfig(config);
				} catch (err) {
					ctx.ui.notify(`Failed to save config: ${errorMessage(err)}`, "error");
					return false;
				}

				// Drop the provider immediately; pi.unregisterProvider takes
				// effect without a reload, and prevents refreshModels from
				// re-populating the removed endpoint.
				pi.unregisterProvider(endpoint.name);
				ctx.ui.notify(`Removed ${endpoint.name}.`, "info");
				return true;
			};

			for (;;) {
				const summary =
					config.endpoints.length === 0
						? "no endpoints configured"
						: config.endpoints.map((e) => `${e.name} → ${e.url}`).join(", ");
				const action = await ctx.ui.select(
					`Model discovery (${summary}):`,
					["Add endpoint…", "Remove endpoint…", "Done"],
				);
				if (!action || action === "Done") return;
				if (action === "Add endpoint…") await addEndpoint();
				else if (action === "Remove endpoint…") await removeEndpoint();
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		const parts = startupResults.map((r) =>
			r.error ? `${r.endpoint.name}: FAILED (${r.error})` : `${r.endpoint.name}: ${r.models.length} model(s)`,
		);
		const anyError = startupResults.some((r) => r.error);
		ctx.ui.notify(
			`[model-discovery] ${parts.join("; ")}` +
				(anyError ? ". Use /discover-models or /model-discovery to retry or reconfigure." : ""),
			anyError ? "warning" : "info",
		);
	});
}