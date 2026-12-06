/**
 * Configuration resolution for the model-discovery extension.
 *
 * Precedence (highest wins):
 *   1. Environment variables (PI_MODEL_DISCOVERY_*)
 *   2. Config file:
 *        $PI_MODEL_DISCOVERY_CONFIG, or
 *        ./.pi/model-discovery.json (project), or
 *        ~/.pi/agent/model-discovery.json (global)
 *   3. Built-in defaults
 *
 * Pure module: no pi imports, so it can be unit/smoke tested with plain node.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface ModelDefaults {
	/**
	 * Explicit override for the fallback context window used when neither the
	 * model entry nor /health reports one. When omitted, the built-in
	 * FALLBACK_CONTEXT_WINDOW (256K) applies.
	 */
	contextWindow?: number;
	/** Fallback max output tokens. */
	maxTokens: number;
	/** Whether discovered models support reasoning/thinking by default. */
	reasoning: boolean;
	/** Input modalities advertised for discovered models. */
	input: Array<"text" | "image">;
}

/** One inference endpoint to discover models from. */
export interface EndpointConfig {
	/** Provider id shown in pi (used as `provider/model` in the model picker). */
	name: string;
	/** Base URL of the OpenAI-compatible API, e.g. http://host:8081/v1 */
	url: string;
	/** Display name for the provider in pi UI. Defaults to `name`. */
	displayName?: string;
	/** API key for this endpoint. Falls back to the global apiKey. */
	apiKey?: string;
}

export interface DiscoveryConfig {
	/** Base URL of the OpenAI-compatible API, e.g. http://host:8081/v1 */
	url: string;
	/** Provider id shown in pi (used as `provider/model` in the model picker). */
	providerName: string;
	/** Display name for the provider in pi UI. */
	providerDisplayName: string;
	/** pi API type for the endpoint. */
	api: "openai-completions" | "openai-responses" | "anthropic-messages";
	/** API key literal, "$ENV_VAR" interpolation, or "not-needed" for open servers. */
	apiKey: string;
	/** Timeout (ms) for the startup discovery fetch. */
	startupTimeoutMs: number;
	defaults: ModelDefaults;
	/**
	 * Endpoints to discover models from. Always non-empty after loadConfig():
	 * populated from the config file's `endpoints` array, or derived from the
	 * legacy single-endpoint fields (url/providerName) when absent.
	 */
	endpoints: EndpointConfig[];
}

export const DEFAULT_CONFIG: DiscoveryConfig = {
	url: "http://host.docker.internal:8081/v1",
	providerName: "discovered",
	providerDisplayName: "Discovered Models",
	api: "openai-completions",
	apiKey: "not-needed",
	startupTimeoutMs: 5000,
	defaults: {
		maxTokens: 16384,
		reasoning: false,
		input: ["text"],
	},
};

function configFilePaths(): string[] {
	const paths: string[] = [];
	if (process.env.PI_MODEL_DISCOVERY_CONFIG) paths.push(process.env.PI_MODEL_DISCOVERY_CONFIG);
	paths.push(join(process.cwd(), ".pi", "model-discovery.json"));
	paths.push(join(homedir(), ".pi", "agent", "model-discovery.json"));
	return paths;
}

function readConfigFile(): Partial<DiscoveryConfig> {
	for (const path of configFilePaths()) {
		if (!existsSync(path)) continue;
		try {
			return JSON.parse(readFileSync(path, "utf8")) as Partial<DiscoveryConfig>;
		} catch (err) {
			console.error(`[model-discovery] ignoring unreadable config ${path}: ${err}`);
		}
	}
	return {};
}

function env(name: string): string | undefined {
	const value = process.env[name];
	return value && value.length > 0 ? value : undefined;
}

/**
 * Resolve "$ENV_VAR" references in secret values (apiKey). A value of the
 * exact form "$NAME" is replaced with the contents of that environment
 * variable; anything else is returned unchanged. If the referenced variable
 * is unset or empty, a warning is logged and the fallback is used.
 */
export function interpolateSecret(value: string, fallback: string): string {
	const match = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(value);
	if (!match) return value;
	const resolved = process.env[match[1]];
	if (!resolved) {
		console.error(`[model-discovery] secret "$${match[1]}" references unset env var ${match[1]}; using default`);
		return fallback;
	}
	return resolved;
}

/** Parse a positive finite number, falling back when the value is invalid (e.g. NaN). */
function positiveNumber(value: unknown, fallback: number): number {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Path of the global config file written by the setup wizard. */
export function globalConfigPath(): string {
	return join(homedir(), ".pi", "agent", "model-discovery.json");
}

/**
 * Persist the given config to the global config file. Returns the path written.
 * The file may contain an API key, so it is written (and tightened) to 0600.
 */
export function saveConfig(config: DiscoveryConfig): string {
	const path = globalConfigPath();
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(config, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
	// writeFileSync's mode only applies when creating the file; tighten
	// pre-existing files too.
	chmodSync(path, 0o600);
	return path;
}

/** Resolve the effective configuration from env, config file, and defaults. */
export function loadConfig(): DiscoveryConfig {
	const file = readConfigFile();
	const fileDefaults = (file.defaults ?? {}) as Partial<ModelDefaults>;

	const url = env("PI_MODEL_DISCOVERY_URL") ?? file.url ?? DEFAULT_CONFIG.url;
	const providerName = env("PI_MODEL_DISCOVERY_PROVIDER") ?? file.providerName ?? DEFAULT_CONFIG.providerName;
	const apiKey = interpolateSecret(env("PI_MODEL_DISCOVERY_API_KEY") ?? file.apiKey ?? DEFAULT_CONFIG.apiKey, DEFAULT_CONFIG.apiKey);

	// An explicit `endpoints` array in the config file is authoritative, even
	// when empty (the user removed all endpoints via the wizard). Only fall
	// back to the legacy url/providerName fields when the key is absent.
	const endpoints: EndpointConfig[] = Array.isArray(file.endpoints)
		? file.endpoints
				.filter((e) => e && typeof e.name === "string" && typeof e.url === "string")
				.map((e) => ({
					name: e.name,
					url: e.url,
					displayName: e.displayName,
					apiKey: e.apiKey !== undefined ? interpolateSecret(e.apiKey, DEFAULT_CONFIG.apiKey) : undefined,
				}))
		: [{ name: providerName, url, apiKey }];

	return {
		url,
		providerName,
		providerDisplayName: file.providerDisplayName ?? DEFAULT_CONFIG.providerDisplayName,
		api: file.api ?? DEFAULT_CONFIG.api,
		apiKey,
		startupTimeoutMs: positiveNumber(
			env("PI_MODEL_DISCOVERY_TIMEOUT_MS") ?? file.startupTimeoutMs ?? DEFAULT_CONFIG.startupTimeoutMs,
			DEFAULT_CONFIG.startupTimeoutMs,
		),
		defaults: {
			...(fileDefaults.contextWindow !== undefined
				? { contextWindow: Number(fileDefaults.contextWindow) }
				: {}),
			maxTokens: positiveNumber(fileDefaults.maxTokens, DEFAULT_CONFIG.defaults.maxTokens),
			reasoning: fileDefaults.reasoning ?? DEFAULT_CONFIG.defaults.reasoning,
			input: fileDefaults.input ?? DEFAULT_CONFIG.defaults.input,
		},
		endpoints,
	};
}