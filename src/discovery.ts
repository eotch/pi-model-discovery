/**
 * Model discovery: fetch an OpenAI-compatible /v1/models endpoint and
 * normalize the response into pi model definitions.
 *
 * Pure module: no pi imports, so it can be smoke tested with plain node.
 */

import type { ModelDefaults } from "./config.ts";

/** Minimal shape of a pi model definition produced by discovery. */
export interface DiscoveredModel {
	id: string;
	name: string;
	reasoning: boolean;
	input: Array<"text" | "image">;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
}

/** Raw model entry as returned by /v1/models (OpenAI shape + common extras). */
interface RawModel {
	id?: string;
	name?: string;
	owned_by?: string;
	// Common non-standard fields some servers expose:
	context_window?: number;
	context_length?: number;
	n_ctx?: number;
	max_tokens?: number;
	max_output_tokens?: number;
	reasoning?: boolean;
}

export interface DiscoverOptions {
	/** Base URL, e.g. http://host:8081/v1 (trailing /v1 or / both accepted). */
	url: string;
	apiKey?: string;
	defaults: ModelDefaults;
	/** Per-request timeout in ms. */
	timeoutMs?: number;
	/**
	 * When true (default), probe the server's /health endpoint for a reported
	 * context_length and use it when present. Best-effort: failures are ignored.
	 */
	probeHealth?: boolean;
}

/**
 * Fallback context window when neither the model entry nor /health reports one.
 * 256K is a conservative middle ground: large enough for real coding sessions,
 * small enough to stay well under the ~1M-token crash zone observed on the
 * MLX server (800K worked, ~1M killed it).
 * Override via `defaults.contextWindow` in the config file.
 */
export const FALLBACK_CONTEXT_WINDOW = 262144;

/** Resolve the effective fallback context window: config override, else the built-in constant. */
export function resolveFallbackContextWindow(defaults: ModelDefaults): number {
	const override = defaults.contextWindow;
	return Number.isFinite(override) && (override as number) > 0 ? (override as number) : FALLBACK_CONTEXT_WINDOW;
}

/** Extract a human-readable message from an unknown thrown value. */
export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * Derive a provider name from an endpoint URL, e.g.
 * http://127.0.0.1:8081/v1 -> 127.0.0.1_8081. Falls back to "discovered"
 * when the URL yields no usable characters.
 */
export function deriveProviderName(url: string): string {
	const name = url
		.replace(/^https?:\/\//, "")
		.replace(/\/.*$/, "")
		.replace(/[^\w.-]+/g, "_");
	return name || "discovered";
}

/**
 * Heuristic: model ids that look like reasoning/thinking models.
 * Used only when the server does not report an explicit `reasoning` flag.
 */
const REASONING_ID_PATTERN =
	/(^|[\/_\-.])(r1|qwq|reason(?:ing)?|think(?:ing)?|o[134](?:[\-_]|$)|deepseek-r[1t]|magistral|qwen3?(?:[\-_])?(?:m|thinking))/i;

/** True if the model id matches known reasoning-model naming patterns. */
export function detectReasoning(id: string): boolean {
	return REASONING_ID_PATTERN.test(id);
}

/** Normalize a raw /v1/models entry into a pi model definition. */
export function normalizeModel(
	raw: RawModel,
	defaults: ModelDefaults,
	healthContextLength?: number,
): DiscoveredModel | null {
	const id = typeof raw.id === "string" ? raw.id.trim() : "";
	if (!id) return null;

	// Context window precedence:
	//   1. per-model field from /v1/models (context_window / context_length / n_ctx)
	//   2. server-reported context_length from /health (e.g. mlx-engine)
	//   3. defaults.contextWindow override, else FALLBACK_CONTEXT_WINDOW (256K)
	const reported = raw.context_window ?? raw.context_length ?? raw.n_ctx;
	const contextWindow =
		Number.isFinite(reported) && (reported as number) > 0
			? (reported as number)
			: healthContextLength && healthContextLength > 0
				? healthContextLength
				: resolveFallbackContextWindow(defaults);
	const maxTokens = raw.max_tokens ?? raw.max_output_tokens ?? defaults.maxTokens;

	return {
		id,
		name: raw.name?.trim() || id,
		// Explicit server flag wins; otherwise fall back to id-pattern detection,
		// then to the configured default.
		reasoning: raw.reasoning ?? (detectReasoning(id) || defaults.reasoning),
		input: defaults.input,
		// Local/self-hosted servers are assumed free; adjust if your endpoint bills.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : defaults.maxTokens,
	};
}

/**
 * Best-effort probe of the server's /health endpoint for a reported
 * context_length (mlx-engine and similar servers expose it there when known).
 * Returns undefined on any failure, 404, or missing/invalid field.
 */
export async function probeHealthContextLength(
	baseUrl: string,
	apiKey?: string,
	timeoutMs = 5000,
	signal?: AbortSignal,
): Promise<number | undefined> {
	try {
		const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
		const headers: Record<string, string> = { accept: "application/json" };
		if (apiKey && apiKey !== "not-needed") {
			headers.authorization = `Bearer ${apiKey}`;
		}
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		const response = await fetch(`${root}/health`, { headers, signal: combined });
		if (!response.ok) return undefined;
		const body = (await response.json()) as unknown;
		if (body && typeof body === "object") {
			const value = (body as { context_length?: unknown }).context_length;
			if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** Parse the response body, tolerating both `{ data: [...] }` and bare `[...]`. */
export function parseModelList(body: unknown): RawModel[] {
	if (Array.isArray(body)) return body as RawModel[];
	if (body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data)) {
		return (body as { data: RawModel[] }).data;
	}
	return [];
}

/**
 * Fetch and normalize the model list from the configured endpoint.
 * Throws on network/HTTP errors; returns [] if the server lists no models.
 */
export async function discoverModels(options: DiscoverOptions, signal?: AbortSignal): Promise<DiscoveredModel[]> {
	const base = options.url.replace(/\/+$/, "");
	const url = `${base}/models`;

	const headers: Record<string, string> = { accept: "application/json" };
	if (options.apiKey && options.apiKey !== "not-needed") {
		headers.authorization = `Bearer ${options.apiKey}`;
	}

	const timeoutMs = options.timeoutMs ?? 10000;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

	const response = await fetch(url, { headers, signal: combined });
	if (!response.ok) {
		throw new Error(`GET ${url} failed: ${response.status} ${response.statusText}`);
	}

	// Kick off the best-effort /health probe (for a server-reported context
	// length) in parallel with parsing the response body; failures are
	// silently ignored and the probe never rejects.
	const healthProbe =
		options.probeHealth === false
			? undefined
			: probeHealthContextLength(base, options.apiKey, Math.min(timeoutMs, 5000), combined);

	const body = (await response.json()) as unknown;
	const healthContextLength = healthProbe ? await healthProbe : undefined;
	return parseModelList(body)
		.map((raw) => normalizeModel(raw, options.defaults, healthContextLength))
		.filter((m): m is DiscoveredModel => m !== null);
}