/**
 * Shared test helpers: mock HTTP servers, fake pi API, fake UI.
 */

import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Create an isolated temp HOME directory. */
export function makeTempHome(): string {
	return mkdtempSync(join(tmpdir(), "pimd-test-"));
}

/** Close a server, forcibly dropping keep-alive connections so close() resolves. */
function closeServer(server: Server): Promise<void> {
	return new Promise((r) => {
		server.closeAllConnections();
		server.close(() => r());
	});
}

export interface MockServer {
	/** Base URL including /v1, ready for discovery. */
	url: string;
	port: number;
	close(): Promise<void>;
}

/**
 * Start a mock OpenAI-compatible server.
 * - `models`: array for /v1/models data, or null to return 500.
 * - `health`: body for /health (default {"status":"ok"}).
 * - `modelsRaw`: if set, sent verbatim instead of wrapping in {data}.
 */
export async function startMockServer(
	models: unknown[] | null,
	health?: unknown,
	modelsRaw?: unknown,
): Promise<MockServer> {
	const server = createServer((req, res) => {
		const u = new URL(req.url ?? "/", "http://localhost");
		res.setHeader("content-type", "application/json");
		if (u.pathname === "/v1/models" || u.pathname === "/models") {
			if (modelsRaw !== undefined) {
				res.end(JSON.stringify(modelsRaw));
				return;
			}
			if (models === null) {
				res.statusCode = 500;
				res.end(JSON.stringify({ error: "boom" }));
				return;
			}
			res.end(JSON.stringify({ object: "list", data: models }));
		} else if (u.pathname === "/health") {
			res.end(JSON.stringify(health ?? { status: "ok" }));
		} else {
			res.statusCode = 404;
			res.end("Not Found");
		}
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	return {
		url: `http://127.0.0.1:${port}/v1`,
		port,
		close: () => closeServer(server),
	};
}

/** A server that returns invalid JSON on /v1/models. */
export async function startBadJsonServer(): Promise<MockServer> {
	const server = createServer((_req, res) => {
		res.setHeader("content-type", "application/json");
		res.end("{not json");
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	return {
		url: `http://127.0.0.1:${port}/v1`,
		port,
		close: () => closeServer(server),
	};
}

/** Reserve a port then close the server, yielding a URL that refuses connections. */
export async function deadUrl(): Promise<string> {
	const server = createServer();
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	await new Promise((r) => server.close(() => r()));
	return `http://127.0.0.1:${port}/v1`;
}

export interface Notification {
	msg: string;
	type?: string;
}

/** Scriptable fake ctx.ui: queues of select/confirm/input answers. */
export class FakeUI {
	notifications: Notification[] = [];
	selectQueue: (string | undefined)[] = [];
	confirmQueue: boolean[] = [];
	inputQueue: (string | undefined)[] = [];
	selectCalls: { title: string; options: string[] }[] = [];

	async select(title: string, options: string[]): Promise<string | undefined> {
		this.selectCalls.push({ title, options });
		return this.selectQueue.shift();
	}
	async confirm(): Promise<boolean> {
		return this.confirmQueue.shift() ?? false;
	}
	async input(): Promise<string | undefined> {
		return this.inputQueue.shift();
	}
	notify(msg: string, type?: string): void {
		this.notifications.push({ msg, type });
	}
}

export interface FakeCtx {
	hasUI: boolean;
	ui: FakeUI;
}

export function createFakeCtx(hasUI = true): FakeCtx {
	return { hasUI, ui: new FakeUI() };
}

export interface FakePi {
	api: {
		registerProvider(name: string, config: unknown): void;
		unregisterProvider(name: string): void;
		registerCommand(name: string, config: unknown): void;
		on(event: string, handler: unknown): void;
	};
	providers: Map<string, Record<string, unknown>>;
	unregistered: string[];
	commands: Map<string, { description: string; handler: (args: string, ctx: FakeCtx) => Promise<void> }>;
	handlers: Map<string, (event: unknown, ctx: FakeCtx) => Promise<void>>;
}

export function createFakePi(): FakePi {
	const providers = new Map<string, Record<string, unknown>>();
	const unregistered: string[] = [];
	const commands = new Map<string, { description: string; handler: (args: string, ctx: FakeCtx) => Promise<void> }>();
	const handlers = new Map<string, (event: unknown, ctx: FakeCtx) => Promise<void>>();
	return {
		api: {
			registerProvider: (name, config) => void providers.set(name, config as Record<string, unknown>),
			unregisterProvider: (name) => {
				unregistered.push(name);
				providers.delete(name);
			},
			registerCommand: (name, config) => void commands.set(name, config as never),
			on: (event, handler) => void handlers.set(event, handler as never),
		},
		providers,
		unregistered,
		commands,
		handlers,
	};
}

/** Snapshot and restore process.env keys used by the extension. */
const ENV_KEYS = [
	"PI_MODEL_DISCOVERY_URL",
	"PI_MODEL_DISCOVERY_PROVIDER",
	"PI_MODEL_DISCOVERY_API_KEY",
	"PI_MODEL_DISCOVERY_TIMEOUT_MS",
	"PI_MODEL_DISCOVERY_CONFIG",
	"HOME",
];

export function withCleanEnv(fn: () => void | Promise<void>): Promise<void> {
	const saved: Record<string, string | undefined> = {};
	for (const key of ENV_KEYS) saved[key] = process.env[key];
	for (const key of ENV_KEYS) delete process.env[key];
	const restore = () => {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	};
	return Promise.resolve(fn()).then(
		() => void restore(),
		(err) => {
			restore();
			throw err;
		},
	);
}