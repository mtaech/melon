import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	deleteKeyFile,
	keyFileConfigured,
	readKeyFile,
	resolveApiKey,
	writeKeyFile,
} from "../src/key-store.js";
import type { ImageToolConfig } from "../src/config.js";

const dirs: string[] = [];

afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function workdir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "dsh-image-key-"));
	dirs.push(dir);
	return dir;
}

function settings(overrides: Partial<ImageToolConfig>): ImageToolConfig {
	return {
		enabled: true,
		apiKey: "",
		apiKeyEnvironment: undefined,
		apiKeyFile: "",
		baseUrl: "https://api.openai.com/v1",
		baseUrlEnvironment: undefined,
		baseUrlSource: "default",
		model: "gpt-image-2.5-flare",
		outputDir: "",
		timeoutMs: 1000,
		editsTransport: "json",
		multipartImageField: "image",
		...overrides,
	};
}

describe("resolveApiKey", () => {
	test("prefers the literal config key", async () => {
		const dir = await workdir();
		const file = join(dir, "key");
		await writeFile(file, "sk-file");
		const resolved = await resolveApiKey(settings({ apiKey: "sk-config", apiKeyFile: file, apiKeyEnvironment: "sk-env" }));
		expect(resolved).toBe("sk-config");
	});

	test("reads and trims the key file, which wins over the environment", async () => {
		const dir = await workdir();
		const file = join(dir, "key");
		await writeFile(file, "  sk-file\n");
		expect(await resolveApiKey(settings({ apiKeyFile: file, apiKeyEnvironment: "sk-env" }))).toBe("sk-file");
	});

	test("falls back to the environment when no key is stored", async () => {
		const dir = await workdir();
		expect(await resolveApiKey(settings({ apiKeyFile: join(dir, "missing"), apiKeyEnvironment: "sk-env" }))).toBe("sk-env");
	});

	test("a blank file falls through to the environment", async () => {
		const dir = await workdir();
		const file = join(dir, "key");
		await writeFile(file, "   \n");
		expect(await resolveApiKey(settings({ apiKeyFile: file, apiKeyEnvironment: "sk-env" }))).toBe("sk-env");
	});

	test("no source at all resolves to no key", async () => {
		expect(await resolveApiKey(settings({}))).toBe("");
	});
});

describe("key file storage", () => {
	test("write, read, and delete round-trip with private permissions", async () => {
		const dir = await workdir();
		const nested = join(dir, "nested", "key");
		await writeKeyFile(nested, "  sk-new\n");
		expect(await readKeyFile(nested)).toBe("sk-new");
		expect(await keyFileConfigured(nested)).toBe(true);
		expect((await stat(nested)).mode & 0o777).toBe(0o600);
		expect(await deleteKeyFile(nested)).toBe(true);
		expect(await keyFileConfigured(nested)).toBe(false);
		expect(await deleteKeyFile(nested)).toBe(false);
	});

	test("rewriting a key replaces the stored value", async () => {
		const dir = await workdir();
		const file = join(dir, "key");
		await mkdir(dir, { recursive: true });
		await writeKeyFile(file, "sk-first");
		await writeKeyFile(file, "sk-second");
		expect(await readFile(file, "utf8")).toBe("sk-second");
	});

	test("an empty key is refused", async () => {
		const dir = await workdir();
		expect(writeKeyFile(join(dir, "key"), "   ")).rejects.toThrow(/不能为空/);
	});

	test("a missing file reads as no key", async () => {
		const dir = await workdir();
		expect(await readKeyFile(join(dir, "missing"))).toBe("");
		expect(await keyFileConfigured(join(dir, "missing"))).toBe(false);
	});
});
