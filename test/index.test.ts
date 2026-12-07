import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeCtx, createFakePi, deadUrl, makeTempHome, startMockServer, withCleanEnv, FakeUI, type FakePi } from "./helpers.ts";

const MODELS = [
	{ id: "model-a", name: "Model A" },
	{ id: "deepseek-r1-distill" },
];

/** Write a config file pointing at the given endpoint and select it via env. */
function useConfig(home: string, config: Record<string, unknown>): string {
	const file = join(home, "cfg.json");
	writeFileSync(file, JSON.stringify(config));
	process.env.PI_MODEL_DISCOVERY_CONFIG = file;
	return file;
}

async function loadFactory(): Promise<(pi: FakePi["api"]) => Promise<void>> {
	const mod = await import("../src/index.ts");
	return mod.default as unknown as (pi: FakePi["api"]) => Promise<void>;
}

test("FakeUI.confirm defaults to false when the queue is empty", async () => {
	const ui = new FakeUI();
	assert.equal(await ui.confirm(), false);
});

test("startup: registers provider with discovered models; session_start notifies", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const server = await startMockServer(MODELS);
		useConfig(home, { url: server.url, providerName: "testprov", startupTimeoutMs: 2000 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const provider = pi.providers.get("testprov");
		assert.ok(provider, "provider registered");
		assert.equal(provider.baseUrl, server.url);
		const models = provider.models as Array<{ id: string; reasoning: boolean }>;
		assert.equal(models.length, 2);
		assert.equal(models[0].id, "model-a");
		assert.equal(models[1].reasoning, true, "reasoning detected from id");

		const ctx = createFakeCtx();
		await pi.handlers.get("session_start")!({}, ctx);
		assert.equal(ctx.ui.notifications.length, 1);
		assert.match(ctx.ui.notifications[0].msg, /2 model\(s\)/);
		assert.equal(ctx.ui.notifications[0].type, "info");
		await server.close();
	}));

test("startup: dead endpoint registers empty provider; session_start warns", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const url = await deadUrl();
		useConfig(home, { url, providerName: "deadprov", startupTimeoutMs: 500 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const provider = pi.providers.get("deadprov");
		assert.ok(provider);
		assert.deepEqual(provider.models, []);

		const ctx = createFakeCtx();
		await pi.handlers.get("session_start")!({}, ctx);
		assert.match(ctx.ui.notifications[0].msg, /FAILED/);
		assert.equal(ctx.ui.notifications[0].type, "warning");
	}));

test("refreshModels: re-discovers from the endpoint", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const server = await startMockServer(MODELS);
		useConfig(home, { url: server.url, providerName: "refreshprov", startupTimeoutMs: 2000 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const provider = pi.providers.get("refreshprov")!;
		const refresh = provider.refreshModels as (ctx: { signal: AbortSignal }) => Promise<Array<{ id: string }>>;
		const models = await refresh({ signal: new AbortController().signal });
		assert.equal(models.length, 2);
		assert.equal(models[0].id, "model-a");
		await server.close();
	}));

test("/discover-models: reports models per endpoint", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const server = await startMockServer(MODELS);
		useConfig(home, { url: server.url, providerName: "cmdprov", startupTimeoutMs: 2000 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const ctx = createFakeCtx();
		await pi.commands.get("discover-models")!.handler("", ctx);
		assert.equal(ctx.ui.notifications.length, 1);
		assert.match(ctx.ui.notifications[0].msg, /cmdprov .*: 2 model\(s\)/);
		assert.match(ctx.ui.notifications[0].msg, /model-a \(ctx/);
		assert.equal(ctx.ui.notifications[0].type, "info");
		await server.close();
	}));

test("/discover-models: empty and failing endpoints", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const empty = await startMockServer([]);
		const dead = await deadUrl();
		useConfig(home, {
			endpoints: [
				{ name: "emptyprov", url: empty.url },
				{ name: "deadprov", url: dead },
			],
			startupTimeoutMs: 500,
		});
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const ctx = createFakeCtx();
		await pi.commands.get("discover-models")!.handler("", ctx);
		const msg = ctx.ui.notifications[0].msg;
		assert.match(msg, /emptyprov .*: no models found/);
		assert.match(msg, /deadprov .*: FAILED/);
		await empty.close();
	}));

test("/model-discovery: refuses without UI", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		useConfig(home, { url: await deadUrl(), startupTimeoutMs: 300 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const ctx = createFakeCtx(false);
		await pi.commands.get("model-discovery")!.handler("", ctx);
		assert.match(ctx.ui.notifications[0].msg, /requires TUI or RPC/);
	}));

test("/model-discovery: Done exits immediately", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		useConfig(home, { url: await deadUrl(), startupTimeoutMs: 300 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const ctx = createFakeCtx();
		ctx.ui.selectQueue.push("Done");
		await pi.commands.get("model-discovery")!.handler("", ctx);
		assert.equal(ctx.ui.selectCalls.length, 1);
	}));

test("/model-discovery: add endpoint via custom URL, probe, confirm, save, register", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		useConfig(home, { url: await deadUrl(), startupTimeoutMs: 300 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const server = await startMockServer(MODELS);
		const ctx = createFakeCtx();
		// Wizard menu -> Add endpoint... -> URL menu -> custom -> input -> confirm yes -> menu -> Done
		ctx.ui.selectQueue.push("Add endpoint…", "Enter custom URL…", "Done");
		ctx.ui.inputQueue.push(server.url);
		ctx.ui.confirmQueue.push(true);
		await pi.commands.get("model-discovery")!.handler("", ctx);

		// Config file updated with the new endpoint (the derived legacy endpoint
		// from `url` is kept alongside it).
		const saved = JSON.parse(readFileSync(join(home, ".pi", "agent", "model-discovery.json"), "utf8"));
		assert.equal(saved.endpoints.length, 2);
		assert.ok(saved.endpoints.some((e: { url: string }) => e.url === server.url));
		// Provider name derived from host:port.
		const expectedName = server.url.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/[^\w.-]+/g, "_");
		assert.ok(pi.providers.has(expectedName), `provider ${expectedName} registered`);
		assert.equal((pi.providers.get(expectedName)!.models as unknown[]).length, 2);
		assert.match(ctx.ui.notifications.at(-1)!.msg, /Added/);
		await server.close();
	}));

test("/model-discovery: add endpoint deduplicates provider names", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const server = await startMockServer(MODELS);
		const derivedName = server.url.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/[^\w.-]+/g, "_");
		useConfig(home, {
			endpoints: [{ name: derivedName, url: "http://other:1/v1" }],
			startupTimeoutMs: 300,
		});
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const ctx = createFakeCtx();
		ctx.ui.selectQueue.push("Add endpoint…", "Enter custom URL…", "Done");
		ctx.ui.inputQueue.push(server.url);
		ctx.ui.confirmQueue.push(true);
		await pi.commands.get("model-discovery")!.handler("", ctx);

		assert.ok(pi.providers.has(`${derivedName}_2`), "suffixed provider registered");
		await server.close();
	}));

test("/model-discovery: add endpoint cancel paths", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		useConfig(home, { url: await deadUrl(), startupTimeoutMs: 300 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		// Cancel at URL menu.
		let ctx = createFakeCtx();
		ctx.ui.selectQueue.push("Add endpoint…", undefined);
		await pi.commands.get("model-discovery")!.handler("", ctx);
		assert.equal(ctx.ui.notifications.length, 0);

		// Cancel at input.
		ctx = createFakeCtx();
		ctx.ui.selectQueue.push("Add endpoint…", "Enter custom URL…", "Done");
		ctx.ui.inputQueue.push(undefined);
		await pi.commands.get("model-discovery")!.handler("", ctx);

		// Probe failure (dead URL).
		const dead = await deadUrl();
		ctx = createFakeCtx();
		ctx.ui.selectQueue.push("Add endpoint…", "Enter custom URL…", "Done");
		ctx.ui.inputQueue.push(dead);
		await pi.commands.get("model-discovery")!.handler("", ctx);
		assert.match(ctx.ui.notifications.at(-1)!.msg, /Probe failed/);

		// Reachable but empty.
		const empty = await startMockServer([]);
		ctx = createFakeCtx();
		ctx.ui.selectQueue.push("Add endpoint…", "Enter custom URL…", "Done");
		ctx.ui.inputQueue.push(empty.url);
		await pi.commands.get("model-discovery")!.handler("", ctx);
		assert.match(ctx.ui.notifications.at(-1)!.msg, /lists no models/);
		await empty.close();

		// Confirm declined.
		const server = await startMockServer(MODELS);
		ctx = createFakeCtx();
		ctx.ui.selectQueue.push("Add endpoint…", "Enter custom URL…", "Done");
		ctx.ui.inputQueue.push(server.url);
		ctx.ui.confirmQueue.push(false);
		await pi.commands.get("model-discovery")!.handler("", ctx);
		assert.equal(existsSync(join(home, ".pi", "agent", "model-discovery.json")), false, "config not saved");
		await server.close();
	}));

test("/model-discovery: add endpoint rejects an already-configured URL", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const server = await startMockServer(MODELS);
		useConfig(home, { endpoints: [{ name: "existing", url: server.url }], startupTimeoutMs: 300 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		// Selecting the existing URL from the menu is rejected before probing.
		const ctx = createFakeCtx();
		ctx.ui.selectQueue.push("Add endpoint…", server.url, "Done");
		await pi.commands.get("model-discovery")!.handler("", ctx);
		assert.match(ctx.ui.notifications.at(-1)!.msg, /already configured as "existing"/);
		assert.equal(ctx.ui.notifications.at(-1)!.type, "warning");
		assert.equal(existsSync(join(home, ".pi", "agent", "model-discovery.json")), false, "config not saved");

		// Same via custom URL entry.
		const ctx2 = createFakeCtx();
		ctx2.ui.selectQueue.push("Add endpoint…", "Enter custom URL…", "Done");
		ctx2.ui.inputQueue.push(server.url);
		await pi.commands.get("model-discovery")!.handler("", ctx2);
		assert.match(ctx2.ui.notifications.at(-1)!.msg, /already configured/);
		await server.close();
	}));

test("/model-discovery: add endpoint save failure is reported", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		// HOME points at a regular file so mkdirSync in saveConfig fails.
		const blocker = join(home, "blocker");
		writeFileSync(blocker, "not a directory");
		process.env.HOME = blocker;
		useConfig(home, { url: await deadUrl(), startupTimeoutMs: 300 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const server = await startMockServer(MODELS);
		const ctx = createFakeCtx();
		ctx.ui.selectQueue.push("Add endpoint…", "Enter custom URL…", "Done");
		ctx.ui.inputQueue.push(server.url);
		ctx.ui.confirmQueue.push(true);
		await pi.commands.get("model-discovery")!.handler("", ctx);
		assert.match(ctx.ui.notifications.at(-1)!.msg, /Failed to save config/);
		await server.close();
	}));

test("/model-discovery: remove endpoint", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const server = await startMockServer(MODELS);
		useConfig(home, {
			endpoints: [
				{ name: "keep", url: "http://keep:1/v1" },
				{ name: "drop", url: server.url },
			],
			startupTimeoutMs: 300,
		});
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const ctx = createFakeCtx();
		ctx.ui.selectQueue.push("Remove endpoint…", "drop — " + server.url, "Done");
		ctx.ui.confirmQueue.push(true);
		await pi.commands.get("model-discovery")!.handler("", ctx);

		const saved = JSON.parse(readFileSync(join(home, ".pi", "agent", "model-discovery.json"), "utf8"));
		assert.equal(saved.endpoints.length, 1);
		assert.equal(saved.endpoints[0].name, "keep");
		// Provider unregistered immediately (no /reload needed).
		assert.equal(pi.providers.has("drop"), false);
		assert.deepEqual(pi.unregistered, ["drop"]);
		assert.match(ctx.ui.notifications.at(-1)!.msg, /Removed drop/);

		// Cancel at confirm leaves config untouched.
		const ctx2 = createFakeCtx();
		ctx2.ui.selectQueue.push("Remove endpoint…", "keep — http://keep:1/v1", "Done");
		ctx2.ui.confirmQueue.push(false);
		await pi.commands.get("model-discovery")!.handler("", ctx2);
		const saved2 = JSON.parse(readFileSync(join(home, ".pi", "agent", "model-discovery.json"), "utf8"));
		assert.equal(saved2.endpoints.length, 1);
		await server.close();
	}));

test("/model-discovery: remove with no endpoints warns", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		useConfig(home, { endpoints: [], url: await deadUrl(), startupTimeoutMs: 300 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const ctx = createFakeCtx();
		ctx.ui.selectQueue.push("Remove endpoint…", "Done");
		await pi.commands.get("model-discovery")!.handler("", ctx);
		assert.match(ctx.ui.notifications.at(-1)!.msg, /No endpoints configured/);
	}));

test("/model-discovery: remove endpoint save failure is reported", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		// HOME points at a regular file so mkdirSync in saveConfig fails.
		const blocker = join(home, "blocker");
		writeFileSync(blocker, "not a directory");
		process.env.HOME = blocker;
		const dead = await deadUrl();
		useConfig(home, { endpoints: [{ name: "x", url: dead }], startupTimeoutMs: 300 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const ctx = createFakeCtx();
		ctx.ui.selectQueue.push("Remove endpoint…", `x — ${dead}`, "Done");
		ctx.ui.confirmQueue.push(true);
		await pi.commands.get("model-discovery")!.handler("", ctx);
		assert.match(ctx.ui.notifications.at(-1)!.msg, /Failed to save config/);
	}));

test("multi-endpoint startup: endpoint displayName and apiKey overrides", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const server = await startMockServer(MODELS);
		useConfig(home, {
			endpoints: [{ name: "named", url: server.url, displayName: "Named Provider", apiKey: "sk-ep" }],
			apiKey: "sk-global",
			startupTimeoutMs: 2000,
		});
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const provider = pi.providers.get("named")!;
		assert.equal(provider.name, "Named Provider", "endpoint displayName used");
		assert.equal(provider.apiKey, "sk-ep", "endpoint apiKey used over global");

		// refreshModels also honors the endpoint apiKey.
		const refresh = provider.refreshModels as (ctx: { signal: AbortSignal }) => Promise<unknown[]>;
		assert.equal((await refresh({ signal: new AbortController().signal })).length, 2);
		await server.close();
	}));

test("/model-discovery: remove with non-matching selection is a no-op", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const dead = await deadUrl();
		useConfig(home, { endpoints: [{ name: "x", url: dead }], startupTimeoutMs: 300 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const ctx = createFakeCtx();
		// Selection that matches no endpoint -> removeEndpoint returns false, loop continues.
		ctx.ui.selectQueue.push("Remove endpoint…", "bogus — not-an-endpoint", "Done");
		await pi.commands.get("model-discovery")!.handler("", ctx);
		assert.equal(existsSync(join(home, ".pi", "agent", "model-discovery.json")), false, "config untouched");
	}));

test("/model-discovery: unknown menu action loops; remove menu cancel is a no-op", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const dead = await deadUrl();
		useConfig(home, { endpoints: [{ name: "x", url: dead }], startupTimeoutMs: 300 });
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		const ctx = createFakeCtx();
		// Unknown action -> loop continues; then remove menu -> cancel (undefined) -> loop; then Done.
		ctx.ui.selectQueue.push("Something else", "Remove endpoint…", undefined, "Done");
		await pi.commands.get("model-discovery")!.handler("", ctx);
		assert.equal(ctx.ui.selectCalls.length, 4, "menu shown 4 times");
		assert.equal(existsSync(join(home, ".pi", "agent", "model-discovery.json")), false, "config untouched");
	}));

test("multi-endpoint startup: one dead endpoint does not affect the other", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const server = await startMockServer(MODELS);
		const dead = await deadUrl();
		useConfig(home, {
			endpoints: [
				{ name: "good", url: server.url },
				{ name: "bad", url: dead },
			],
			startupTimeoutMs: 500,
		});
		const factory = await loadFactory();
		const pi = createFakePi();
		await factory(pi.api);

		assert.equal((pi.providers.get("good")!.models as unknown[]).length, 2);
		assert.deepEqual(pi.providers.get("bad")!.models, []);

		const ctx = createFakeCtx();
		await pi.handlers.get("session_start")!({}, ctx);
		assert.match(ctx.ui.notifications[0].msg, /good: 2 model\(s\); bad: FAILED/);
		assert.equal(ctx.ui.notifications[0].type, "warning");
		await server.close();
	}));