import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageToolConfig } from "../src/config.js";
import {
	clearApiKey,
	saveApiKey,
	saveConfig,
	settingsPayload,
	type SettingsApiDeps,
	type SettingsPathOp,
	type SettingsWriter,
} from "../src/settings-api.js";

const dirs: string[] = [];

afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function workdir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "dsh-image-settings-"));
	dirs.push(dir);
	return dir;
}

function settings(overrides: Partial<ImageToolConfig> = {}): ImageToolConfig {
	return {
		enabled: true,
		apiKey: "",
		apiKeyEnvironment: undefined,
		apiKeyFile: "",
		baseUrl: "https://api.openai.com/v1",
		baseUrlEnvironment: undefined,
		baseUrlSource: "default",
		model: "gpt-image-2.5-flare",
		modelEnvironment: undefined,
		modelSource: "default",
		outputDir: "",
		timeoutMs: 1000,
		editsTransport: "json",
		multipartImageField: "image",
		...overrides,
	};
}

interface Recorder extends SettingsWriter {
	calls: Array<{ ns: string; ops: readonly SettingsPathOp[] }>;
}

function recorder(): Recorder {
	const calls: Recorder["calls"] = [];
	return {
		calls,
		async mutate(ns, ops) { calls.push({ ns, ops }); },
	};
}

function deps(current: ImageToolConfig, sink?: Recorder): SettingsApiDeps {
	return {
		current: () => current,
		namespace: () => "dsh-image-tool",
		settings: () => sink,
	};
}

describe("settingsPayload", () => {
	test("reports the built-in defaults with no saved values and no key", async () => {
		const dir = await workdir();
		const payload = await settingsPayload(deps(settings({ apiKeyFile: join(dir, "missing") })));
		expect(payload).toEqual({
			baseUrl: "https://api.openai.com/v1",
			baseUrlSource: "default",
			defaultBaseUrl: "https://api.openai.com/v1",
			baseUrlEnvironment: null,
			model: "gpt-image-2.5-flare",
			modelSource: "default",
			defaultModel: "gpt-image-2.5-flare",
			modelEnvironment: null,
			apiKey: { configured: false, source: "none", file: join(dir, "missing") },
			settingsWritable: false,
		});
	});

	test("reports environment fallbacks without leaking values", async () => {
		const dir = await workdir();
		const payload = await settingsPayload(deps(settings({
			apiKeyFile: join(dir, "missing"),
			apiKeyEnvironment: "sk-env",
			baseUrl: "https://env.example/v1",
			baseUrlEnvironment: "https://env.example/v1",
			baseUrlSource: "environment",
			model: "gpt-image-2",
			modelEnvironment: "gpt-image-2",
			modelSource: "environment",
		}), recorder()));
		expect(payload.baseUrlSource).toBe("environment");
		expect(payload.baseUrlEnvironment).toBe("https://env.example/v1");
		expect(payload.modelSource).toBe("environment");
		expect(payload.modelEnvironment).toBe("gpt-image-2");
		expect(payload.settingsWritable).toBe(true);
		expect(JSON.stringify(payload)).not.toContain("sk-env");
	});

	test("reports saved values and prefers the key file over the environment", async () => {
		const dir = await workdir();
		const file = join(dir, "key");
		await writeFile(file, "sk-file");
		const payload = await settingsPayload(deps(settings({
			apiKeyFile: file,
			apiKeyEnvironment: "sk-env",
			baseUrl: "https://saved.example/v1",
			baseUrlSource: "config",
			model: "gpt-image-2.5-sunburst",
			modelSource: "config",
		})));
		expect(payload.baseUrlSource).toBe("config");
		expect(payload.modelSource).toBe("config");
		expect(payload.apiKey.source).toBe("file");
	});
});

describe("saveConfig", () => {
	test("normalizes the endpoint and sets both editable fields in one write", async () => {
		const sink = recorder();
		await saveConfig(deps(settings(), sink), { baseUrl: " https://relay.example/v1/ ", model: " gpt-image-2 " });
		expect(sink.calls).toEqual([{
			ns: "dsh-image-tool",
			ops: [
				{ op: "set", path: ["baseUrl"], value: "https://relay.example/v1" },
				{ op: "set", path: ["model"], value: "gpt-image-2" },
			],
		}]);
	});

	test("null resets a field without touching the other", async () => {
		const sink = recorder();
		await saveConfig(deps(settings(), sink), { baseUrl: null });
		await saveConfig(deps(settings(), sink), { model: null });
		expect(sink.calls).toEqual([
			{ ns: "dsh-image-tool", ops: [{ op: "unset", path: ["baseUrl"] }] },
			{ ns: "dsh-image-tool", ops: [{ op: "unset", path: ["model"] }] },
		]);
	});

	test("a blank string resets like null, and undefined fields are skipped", async () => {
		const sink = recorder();
		await saveConfig(deps(settings(), sink), { baseUrl: "   ", model: undefined });
		expect(sink.calls).toEqual([{ ns: "dsh-image-tool", ops: [{ op: "unset", path: ["baseUrl"] }] }]);
		await saveConfig(deps(settings(), sink), {});
		expect(sink.calls).toHaveLength(1);
	});

	test("refuses without a settings service", async () => {
		await expect(saveConfig(deps(settings()), { baseUrl: "https://relay.example/v1" })).rejects.toThrow(/设置服务/);
	});

	test("refuses an unusable endpoint before writing", async () => {
		const sink = recorder();
		await expect(saveConfig(deps(settings(), sink), { baseUrl: "relay.example/v1" })).rejects.toThrow(/http/);
		expect(sink.calls).toEqual([]);
	});

	test("refuses an over-long model name", async () => {
		const sink = recorder();
		await expect(saveConfig(deps(settings(), sink), { model: "x".repeat(201) })).rejects.toThrow(/过长/);
		expect(sink.calls).toEqual([]);
	});
});

describe("API key storage", () => {
	test("saves into the configured key file and clears it again", async () => {
		const dir = await workdir();
		const file = join(dir, "nested", "key");
		const bindings = deps(settings({ apiKeyFile: file }));
		await saveApiKey(bindings, "sk-saved");
		expect(await readFile(file, "utf8")).toBe("sk-saved");
		await clearApiKey(bindings);
		await expect(readFile(file, "utf8")).rejects.toThrow();
	});

	test("a blank key is refused", async () => {
		const dir = await workdir();
		await expect(saveApiKey(deps(settings({ apiKeyFile: join(dir, "key") })), "  ")).rejects.toThrow(/不能为空/);
	});
});
