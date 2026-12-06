/**
 * Smoke test: run discovery against the configured endpoint and print results.
 *
 * Usage:
 *   node scripts/smoke.ts [url]
 *
 * Exits non-zero if discovery fails or returns zero models.
 */

import { loadConfig } from "../src/config.ts";
import { discoverModels, errorMessage, probeHealthContextLength } from "../src/discovery.ts";

const config = loadConfig();
const url = process.argv[2] ?? config.url;

console.log(`Config:`);
console.log(`  url:            ${config.url}`);
console.log(`  provider:       ${config.providerName}`);
console.log(`  api:            ${config.api}`);
console.log(`  defaults:       out=${config.defaults.maxTokens} reasoning=${config.defaults.reasoning}${config.defaults.contextWindow ? ` ctxOverride=${config.defaults.contextWindow}` : ""}`);
console.log(`\nProbing ${url.replace(/\/v1\/?$/, "")}/health for context_length ...`);
const healthCtx = await probeHealthContextLength(url, config.apiKey, 5000);
console.log(healthCtx ? `  server reports context_length: ${healthCtx}` : "  no context_length reported (will use 256K fallback)");

console.log(`\nDiscovering models from ${url} ...`);

try {
	const models = await discoverModels({
		url,
		apiKey: config.apiKey,
		defaults: config.defaults,
		timeoutMs: 15000,
	});

	if (models.length === 0) {
		console.error("FAIL: endpoint reachable but returned no models");
		process.exit(1);
	}

	console.log(`OK: ${models.length} model(s):`);
	for (const m of models) {
		console.log(`  - ${m.id}  (name: ${m.name}, ctx: ${m.contextWindow}, maxTokens: ${m.maxTokens}, reasoning: ${m.reasoning})`);
	}
} catch (err) {
	console.error(`FAIL: ${errorMessage(err)}`);
	process.exit(1);
}