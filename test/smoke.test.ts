import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { makeTempHome, startMockServer, withCleanEnv } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const smokeScript = join(projectRoot, "scripts", "smoke.ts");

/** Run the smoke script; returns combined stdout+stderr and the exit code. */
function runSmoke(url: string | undefined, env: Record<string, string>): Promise<{ output: string; code: number }> {
	return execFileAsync(process.execPath, [smokeScript, ...(url ? [url] : [])], {
		env: { ...process.env, ...env },
		cwd: projectRoot,
	})
		.then(({ stdout }) => ({ output: stdout, code: 0 }))
		.catch((err: { stdout?: string; stderr?: string; code?: number }) => ({
			output: `${err.stdout ?? ""}${err.stderr ?? ""}`,
			code: err.code ?? 1,
		}));
}

test("smoke: succeeds against a live endpoint", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		const server = await startMockServer([{ id: "smoke-model", name: "Smoke" }], { status: "ok", context_length: 65536 });
		try {
			const { output, code } = await runSmoke(server.url, { HOME: home });
			assert.equal(code, 0);
			assert.match(output, /server reports context_length: 65536/);
			assert.match(output, /OK: 1 model\(s\)/);
			assert.match(output, /smoke-model/);
		} finally {
			await server.close();
		}
	}));

test("smoke: fails on unreachable endpoint", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		const { output, code } = await runSmoke("http://127.0.0.1:1/v1", { HOME: home });
		assert.notEqual(code, 0);
		assert.match(output, /FAIL/);
	}));

test("smoke: no url argument falls back to config, shows contextWindow override", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		const server = await startMockServer([{ id: "cfg-model" }]);
		const file = join(home, "cfg.json");
		writeFileSync(file, JSON.stringify({ url: server.url, defaults: { contextWindow: 500000, maxTokens: 1024 } }));
		try {
			// No url argument: smoke.ts must use the config file's url.
			const { output, code } = await runSmoke(undefined, { HOME: home, PI_MODEL_DISCOVERY_CONFIG: file });
			assert.equal(code, 0);
			assert.match(output, new RegExp(server.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
			assert.match(output, /ctxOverride=500000/);
			assert.match(output, /cfg-model/);
		} finally {
			await server.close();
		}
	}));

test("smoke: fails when endpoint lists no models", async () =>
	withCleanEnv(async () => {
		const home = makeTempHome();
		const server = await startMockServer([]);
		try {
			const { output, code } = await runSmoke(server.url, { HOME: home });
			assert.notEqual(code, 0);
			assert.match(output, /FAIL: endpoint reachable but returned no models/);
		} finally {
			await server.close();
		}
	}));