import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
	FALLBACK_CONTEXT_WINDOW,
	deriveProviderName,
	detectReasoning,
	discoverModels,
	errorMessage,
	normalizeModel,
	parseModelList,
	probeHealthContextLength,
	resolveFallbackContextWindow,
} from "../src/discovery.ts";
import type { ModelDefaults } from "../src/config.ts";
import { deadUrl, startMockServer } from "./helpers.ts";

const DEFAULTS: ModelDefaults = { maxTokens: 16384, reasoning: false, input: ["text"] };

test("deriveProviderName: host:port derivation and empty fallback", () => {
	assert.equal(deriveProviderName("http://127.0.0.1:8081/v1"), "127.0.0.1_8081");
	assert.equal(deriveProviderName("https://example.com/v1"), "example.com");
	assert.equal(deriveProviderName("http://localhost:1234"), "localhost_1234");
	// URL with no usable host characters falls back.
	assert.equal(deriveProviderName("/v1"), "discovered");
	assert.equal(deriveProviderName(""), "discovered");
});

test("errorMessage: Error and non-Error values", () => {
	assert.equal(errorMessage(new Error("boom")), "boom");
	assert.equal(errorMessage("plain string"), "plain string");
	assert.equal(errorMessage(42), "42");
	assert.equal(errorMessage(null), "null");
});

test("detectReasoning: known reasoning model patterns", () => {
	for (const id of ["deepseek-r1-distill", "Qwen3-30B-A3B-Thinking", "o3-mini", "qwq-32b", "magistral-small", "my/reasoning-model", "foo-thinking-bar"]) {
		assert.equal(detectReasoning(id), true, `expected reasoning: ${id}`);
	}
});

test("detectReasoning: non-reasoning model ids", () => {
	for (const id of ["gpt-oss-20b", "llama-3.1-8b", "mlx-community/Qwen4-35B-A3B-8bit", ""]) {
		assert.equal(detectReasoning(id), false, `expected plain: ${id}`);
	}
});

test("resolveFallbackContextWindow: override and fallback", () => {
	assert.equal(resolveFallbackContextWindow(DEFAULTS), FALLBACK_CONTEXT_WINDOW);
	assert.equal(resolveFallbackContextWindow({ ...DEFAULTS, contextWindow: 786432 }), 786432);
	// Invalid overrides are ignored.
	assert.equal(resolveFallbackContextWindow({ ...DEFAULTS, contextWindow: 0 }), FALLBACK_CONTEXT_WINDOW);
	assert.equal(resolveFallbackContextWindow({ ...DEFAULTS, contextWindow: -5 }), FALLBACK_CONTEXT_WINDOW);
	assert.equal(resolveFallbackContextWindow({ ...DEFAULTS, contextWindow: NaN }), FALLBACK_CONTEXT_WINDOW);
});

test("normalizeModel: rejects entries without an id", () => {
	assert.equal(normalizeModel({}, DEFAULTS), null);
	assert.equal(normalizeModel({ id: "   " }, DEFAULTS), null);
});

test("normalizeModel: context window precedence", () => {
	// 1. per-model field wins
	const a = normalizeModel({ id: "m", n_ctx: 32768 }, DEFAULTS, 131072);
	assert.equal(a?.contextWindow, 32768);
	// 2. health-reported length
	const b = normalizeModel({ id: "m" }, DEFAULTS, 131072);
	assert.equal(b?.contextWindow, 131072);
	// 3. config override
	const c = normalizeModel({ id: "m" }, { ...DEFAULTS, contextWindow: 500000 });
	assert.equal(c?.contextWindow, 500000);
	// 4. built-in fallback
	const d = normalizeModel({ id: "m" }, DEFAULTS);
	assert.equal(d?.contextWindow, FALLBACK_CONTEXT_WINDOW);
	// Invalid per-model values fall through.
	const e = normalizeModel({ id: "m", context_window: -1 }, DEFAULTS, 999);
	assert.equal(e?.contextWindow, 999);
});

test("normalizeModel: name, reasoning, maxTokens, cost", () => {
	const m = normalizeModel({ id: "deepseek-r1", name: "  DeepSeek R1  ", reasoning: false, max_tokens: 4096 }, DEFAULTS);
	assert.equal(m?.name, "DeepSeek R1");
	assert.equal(m?.reasoning, false, "explicit server flag wins over id detection");
	assert.equal(m?.maxTokens, 4096);
	assert.deepEqual(m?.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

	// No name -> id; reasoning detected from id; invalid maxTokens -> default.
	const n = normalizeModel({ id: "qwq-32b", max_tokens: 0 }, DEFAULTS);
	assert.equal(n?.name, "qwq-32b");
	assert.equal(n?.reasoning, true);
	assert.equal(n?.maxTokens, DEFAULTS.maxTokens);
});

test("parseModelList: tolerates shapes", () => {
	assert.deepEqual(parseModelList({ data: [{ id: "a" }] }), [{ id: "a" }]);
	assert.deepEqual(parseModelList([{ id: "b" }]), [{ id: "b" }]);
	assert.deepEqual(parseModelList("garbage"), []);
	assert.deepEqual(parseModelList(null), []);
	assert.deepEqual(parseModelList({ data: "not an array" }), []);
});

test("probeHealthContextLength: reports context_length when present", async () => {
	const server = await startMockServer([], { status: "ok", context_length: 262144 });
	try {
		assert.equal(await probeHealthContextLength(server.url), 262144);
	} finally {
		await server.close();
	}
});

test("probeHealthContextLength: undefined when absent or invalid", async () => {
	const server = await startMockServer([], { status: "ok" });
	try {
		assert.equal(await probeHealthContextLength(server.url), undefined);
	} finally {
		await server.close();
	}

	const bad = await startMockServer([], { context_length: "huge" });
	try {
		assert.equal(await probeHealthContextLength(bad.url), undefined);
	} finally {
		await bad.close();
	}

	const negative = await startMockServer([], { context_length: -1 });
	try {
		assert.equal(await probeHealthContextLength(negative.url), undefined);
	} finally {
		await negative.close();
	}
});

test("probeHealthContextLength: undefined on HTTP error or bad JSON", async () => {
	// 404 on /health (mock server 404s any path that is not /health or /v1/models)
	const server = await startMockServer([]);
	try {
		assert.equal(await probeHealthContextLength(`http://127.0.0.1:${server.port}/nope`), undefined);
	} finally {
		await server.close();
	}

	// Invalid JSON body on /health -> response.json() throws -> caught.
	const badJson = createServer((_req, res) => {
		res.setHeader("content-type", "application/json");
		res.end("{not json");
	});
	await new Promise<void>((r) => badJson.listen(0, "127.0.0.1", r));
	const badJsonPort = (badJson.address() as { port: number }).port;
	try {
		assert.equal(await probeHealthContextLength(`http://127.0.0.1:${badJsonPort}/v1`), undefined);
	} finally {
		badJson.closeAllConnections();
		await new Promise((r) => badJson.close(() => r()));
	}
});

test("probeHealthContextLength: sends Authorization header when apiKey set", async () => {
	let authHeader: string | undefined;
	const server = createServer((req, res) => {
		authHeader = req.headers.authorization;
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ status: "ok", context_length: 4096 }));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	try {
		assert.equal(await probeHealthContextLength(`http://127.0.0.1:${port}/v1`, "sk-test"), 4096);
		assert.equal(authHeader, "Bearer sk-test");
	} finally {
		server.closeAllConnections();
		await new Promise((r) => server.close(() => r()));
	}
});

test("probeHealthContextLength: undefined on connection failure", async () => {
	assert.equal(await probeHealthContextLength(await deadUrl(), undefined, 1000), undefined);
});

test("discoverModels: fetches, normalizes, applies health context length", async () => {
	const server = await startMockServer(
		[{ id: "model-a", name: "Model A" }, { id: "model-b" }, { no_id: true }],
		{ status: "ok", context_length: 131072 },
	);
	try {
		const models = await discoverModels({ url: server.url, defaults: DEFAULTS });
		assert.equal(models.length, 2, "entry without id is dropped");
		assert.equal(models[0].id, "model-a");
		assert.equal(models[0].name, "Model A");
		assert.equal(models[0].contextWindow, 131072);
		assert.equal(models[1].contextWindow, 131072);
	} finally {
		await server.close();
	}
});

test("discoverModels: probeHealth=false skips the health probe", async () => {
	const server = await startMockServer([{ id: "m" }], { status: "ok", context_length: 131072 });
	try {
		const models = await discoverModels({ url: server.url, defaults: DEFAULTS, probeHealth: false });
		assert.equal(models[0].contextWindow, FALLBACK_CONTEXT_WINDOW);
	} finally {
		await server.close();
	}
});

test("discoverModels: throws on HTTP error", async () => {
	const server = await startMockServer(null);
	try {
		await assert.rejects(() => discoverModels({ url: server.url, defaults: DEFAULTS }), /failed: 500/);
	} finally {
		await server.close();
	}
});

test("discoverModels: throws on connection failure", async () => {
	await assert.rejects(async () => discoverModels({ url: await deadUrl(), defaults: DEFAULTS, timeoutMs: 1000 }));
});

test("discoverModels: respects an external abort signal", async () => {
	const server = await startMockServer([{ id: "m" }]);
	try {
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(() => discoverModels({ url: server.url, defaults: DEFAULTS }, controller.signal));
	} finally {
		await server.close();
	}
});

test("discoverModels: sends Authorization header when apiKey set", async () => {
	let authHeader: string | undefined;
	const server = createServer((req, res) => {
		authHeader = req.headers.authorization;
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ object: "list", data: [{ id: "auth-model" }] }));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	try {
		const models = await discoverModels({ url: `http://127.0.0.1:${port}/v1`, apiKey: "sk-test", defaults: DEFAULTS });
		assert.equal(models.length, 1);
		assert.equal(authHeader, "Bearer sk-test");
	} finally {
		server.closeAllConnections();
		await new Promise((r) => server.close(() => r()));
	}
});

test("discoverModels: bare-array response shape", async () => {
	const server = await startMockServer(null, undefined, [{ id: "bare" }]);
	try {
		const models = await discoverModels({ url: server.url, defaults: DEFAULTS });
		assert.equal(models.length, 1);
		assert.equal(models[0].id, "bare");
	} finally {
		await server.close();
	}
});