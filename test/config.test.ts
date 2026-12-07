import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG, globalConfigPath, loadConfig, saveConfig } from "../src/config.ts";
import { makeTempHome, withCleanEnv } from "./helpers.ts";

test("withCleanEnv restores env vars when the callback throws", async () => {
	process.env.PI_MODEL_DISCOVERY_URL = "http://keep:1/v1";
	await assert.rejects(withCleanEnv(async () => {
		throw new Error("boom");
	}), /boom/);
	assert.equal(process.env.PI_MODEL_DISCOVERY_URL, "http://keep:1/v1", "env restored after throw");
	delete process.env.PI_MODEL_DISCOVERY_URL;
});

test("loadConfig: built-in defaults with empty environment", () =>
	withCleanEnv(() => {
		const home = makeTempHome();
		process.env.HOME = home;
		const config = loadConfig();
		assert.equal(config.url, DEFAULT_CONFIG.url);
		assert.equal(config.providerName, "discovered");
		assert.equal(config.api, "openai-completions");
		assert.equal(config.apiKey, "not-needed");
		assert.equal(config.startupTimeoutMs, 5000);
		assert.deepEqual(config.defaults, { maxTokens: 16384, reasoning: false, input: ["text"] });
		// Single endpoint derived from legacy fields.
		assert.equal(config.endpoints.length, 1);
		assert.equal(config.endpoints[0].name, "discovered");
		assert.equal(config.endpoints[0].url, DEFAULT_CONFIG.url);
	}));

test("loadConfig: env var overrides", () =>
	withCleanEnv(() => {
		process.env.HOME = makeTempHome();
		process.env.PI_MODEL_DISCOVERY_URL = "http://example.com:1234/v1";
		process.env.PI_MODEL_DISCOVERY_PROVIDER = "envprov";
		process.env.PI_MODEL_DISCOVERY_API_KEY = "sk-test";
		process.env.PI_MODEL_DISCOVERY_TIMEOUT_MS = "1234";
		const config = loadConfig();
		assert.equal(config.url, "http://example.com:1234/v1");
		assert.equal(config.providerName, "envprov");
		assert.equal(config.apiKey, "sk-test");
		assert.equal(config.startupTimeoutMs, 1234);
		assert.equal(config.endpoints[0].name, "envprov");
		assert.equal(config.endpoints[0].url, "http://example.com:1234/v1");
	}));

test("loadConfig: empty env vars are ignored", () =>
	withCleanEnv(() => {
		process.env.HOME = makeTempHome();
		process.env.PI_MODEL_DISCOVERY_URL = "";
		process.env.PI_MODEL_DISCOVERY_PROVIDER = "";
		const config = loadConfig();
		assert.equal(config.url, DEFAULT_CONFIG.url);
		assert.equal(config.providerName, "discovered");
	}));

test("loadConfig: config file with endpoints array", () =>
	withCleanEnv(() => {
		const home = makeTempHome();
		process.env.HOME = home;
		const file = join(home, "cfg.json");
		writeFileSync(
			file,
			JSON.stringify({
				endpoints: [
					{ name: "a", url: "http://a:1/v1", displayName: "A", apiKey: "ka" },
					{ name: "b", url: "http://b:2/v1" },
				],
				defaults: { contextWindow: 500000, maxTokens: 4096, reasoning: true, input: ["text", "image"] },
			}),
		);
		process.env.PI_MODEL_DISCOVERY_CONFIG = file;
		const config = loadConfig();
		assert.equal(config.endpoints.length, 2);
		assert.deepEqual(config.endpoints[0], { name: "a", url: "http://a:1/v1", displayName: "A", apiKey: "ka" });
		assert.equal(config.endpoints[1].displayName, undefined);
		assert.equal(config.defaults.contextWindow, 500000);
		assert.equal(config.defaults.maxTokens, 4096);
		assert.equal(config.defaults.reasoning, true);
	}));

test("loadConfig: invalid endpoint entries are filtered out", () =>
	withCleanEnv(() => {
		const home = makeTempHome();
		process.env.HOME = home;
		const file = join(home, "cfg.json");
		writeFileSync(
			file,
			JSON.stringify({
				endpoints: [
					{ name: "ok", url: "http://ok:1/v1" },
					{ name: "missing-url" },
					{ url: "http://no-name/v1" },
					null,
				],
			}),
		);
		process.env.PI_MODEL_DISCOVERY_CONFIG = file;
		const config = loadConfig();
		assert.equal(config.endpoints.length, 1);
		assert.equal(config.endpoints[0].name, "ok");
	}));

test("loadConfig: explicit empty endpoints array means no endpoints", () =>
	withCleanEnv(() => {
		const home = makeTempHome();
		process.env.HOME = home;
		const file = join(home, "cfg.json");
		writeFileSync(file, JSON.stringify({ endpoints: [], url: "http://legacy:9/v1", providerName: "legacy" }));
		process.env.PI_MODEL_DISCOVERY_CONFIG = file;
		const config = loadConfig();
		assert.equal(config.endpoints.length, 0, "explicit empty endpoints array is authoritative");
	}));

test("loadConfig: unreadable config file logs and falls through to defaults", () =>
	withCleanEnv(() => {
		const home = makeTempHome();
		process.env.HOME = home;
		const file = join(home, "bad.json");
		writeFileSync(file, "{not valid json");
		process.env.PI_MODEL_DISCOVERY_CONFIG = file;
		const errors: unknown[] = [];
		const original = console.error;
		console.error = (...args: unknown[]) => void errors.push(args);
		try {
			const config = loadConfig();
			assert.equal(config.url, DEFAULT_CONFIG.url);
		} finally {
			console.error = original;
		}
		assert.equal(errors.length, 1);
		assert.match(String(errors[0][0]), /ignoring unreadable config/);
	}));

test("loadConfig: project-local .pi/model-discovery.json is picked up", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		process.env.HOME = home;
		const project = makeTempHome();
		mkdirSync(join(project, ".pi"), { recursive: true });
		writeFileSync(join(project, ".pi", "model-discovery.json"), JSON.stringify({ url: "http://proj:7/v1" }));
		const originalCwd = process.cwd();
		process.chdir(project);
		try {
			const config = loadConfig();
			assert.equal(config.url, "http://proj:7/v1");
		} finally {
			process.chdir(originalCwd);
		}
	}));

test("loadConfig: invalid startupTimeoutMs falls back to default", () =>
	withCleanEnv(() => {
		process.env.HOME = makeTempHome();
		process.env.PI_MODEL_DISCOVERY_TIMEOUT_MS = "5s"; // not a number -> NaN
		assert.equal(loadConfig().startupTimeoutMs, DEFAULT_CONFIG.startupTimeoutMs);
		process.env.PI_MODEL_DISCOVERY_TIMEOUT_MS = "-1";
		assert.equal(loadConfig().startupTimeoutMs, DEFAULT_CONFIG.startupTimeoutMs);
	}));

test("loadConfig: $ENV_VAR interpolation for apiKey", () =>
	withCleanEnv(() => {
		process.env.HOME = makeTempHome();
		process.env.PI_MODEL_DISCOVERY_API_KEY = "$PMD_TEST_SECRET";
		process.env.PMD_TEST_SECRET = "sk-from-env";
		try {
			assert.equal(loadConfig().apiKey, "sk-from-env");
			// Literal values pass through unchanged.
			process.env.PI_MODEL_DISCOVERY_API_KEY = "sk-literal";
			assert.equal(loadConfig().apiKey, "sk-literal");
		} finally {
			delete process.env.PMD_TEST_SECRET;
		}
	}));

test("loadConfig: unset $ENV_VAR secret falls back to default with a warning", () =>
	withCleanEnv(() => {
		process.env.HOME = makeTempHome();
		process.env.PI_MODEL_DISCOVERY_API_KEY = "$PMD_TEST_MISSING";
		const errors: unknown[] = [];
		const original = console.error;
		console.error = (...args: unknown[]) => void errors.push(args);
		try {
			assert.equal(loadConfig().apiKey, DEFAULT_CONFIG.apiKey);
		} finally {
			console.error = original;
		}
		assert.equal(errors.length, 1);
		assert.match(String(errors[0][0]), /unset env var PMD_TEST_MISSING/);
	}));

test("loadConfig: per-endpoint apiKey supports $ENV_VAR interpolation", () =>
	withCleanEnv(() => {
		const home = makeTempHome();
		process.env.HOME = home;
		const file = join(home, "cfg.json");
		writeFileSync(
			file,
			JSON.stringify({ endpoints: [{ name: "a", url: "http://a:1/v1", apiKey: "$PMD_TEST_EP_KEY" }] }),
		);
		process.env.PI_MODEL_DISCOVERY_CONFIG = file;
		process.env.PMD_TEST_EP_KEY = "sk-endpoint";
		try {
			assert.equal(loadConfig().endpoints[0].apiKey, "sk-endpoint");
		} finally {
			delete process.env.PMD_TEST_EP_KEY;
		}
	}));

test("globalConfigPath and saveConfig round-trip", () =>
	withCleanEnv(() => {
		const home = makeTempHome();
		process.env.HOME = home;
		const path = globalConfigPath();
		assert.equal(path, join(home, ".pi", "agent", "model-discovery.json"));

		const config = loadConfig();
		const written = saveConfig(config);
		assert.equal(written, path);
		const roundTripped = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(roundTripped.url, config.url);
		assert.equal(roundTripped.endpoints.length, 1);
		// Config may contain an API key: file must be owner-only.
		assert.equal(statSync(path).mode & 0o777, 0o600);
	}));

test("saveConfig tightens permissions on a pre-existing world-readable file", () =>
	withCleanEnv(() => {
		const home = makeTempHome();
		process.env.HOME = home;
		const path = globalConfigPath();
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		writeFileSync(path, "{}", { mode: 0o644 });
		assert.equal(statSync(path).mode & 0o777, 0o644);
		saveConfig(loadConfig());
		assert.equal(statSync(path).mode & 0o777, 0o600);
	}));