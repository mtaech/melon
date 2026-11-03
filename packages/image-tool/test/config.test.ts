import { afterEach, describe, expect, test } from "bun:test";
import {
	DEFAULT_API_KEY_FILE,
	DEFAULT_BASE_URL,
	DEFAULT_MODEL,
	DEFAULT_TIMEOUT_MS,
	expandHome,
	normalizeBaseUrl,
	resolveConfig,
	trimTrailingSlash,
} from "../src/config.js";

const TOUCHED = [
	"DSH_IMAGE_ENABLED",
	"DSH_IMAGE_API_KEY",
	"DSH_IMAGE_API_KEY_FILE",
	"DSH_IMAGE_BASE_URL",
	"DSH_IMAGE_MODEL",
	"DSH_IMAGE_OUTPUT_DIR",
	"DSH_IMAGE_TIMEOUT_MS",
	"DSH_IMAGE_EDITS_TRANSPORT",
	"DSH_IMAGE_MULTIPART_FIELD",
	"OPENAI_API_KEY",
] as const;

const saved = new Map<string, string | undefined>(TOUCHED.map((key) => [key, process.env[key]]));

afterEach(() => {
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

function clearEnv(): void {
	for (const key of TOUCHED) delete process.env[key];
}

describe("resolveConfig", () => {
	test("falls back to OpenAI defaults with no config and no environment", () => {
		clearEnv();
		expect(resolveConfig()).toEqual({
			enabled: true,
			apiKey: "",
			apiKeyEnvironment: undefined,
			apiKeyFile: expandHome(DEFAULT_API_KEY_FILE),
			baseUrl: DEFAULT_BASE_URL,
			baseUrlEnvironment: undefined,
			baseUrlSource: "default",
			model: DEFAULT_MODEL,
			modelEnvironment: undefined,
			modelSource: "default",
			outputDir: "",
			timeoutMs: DEFAULT_TIMEOUT_MS,
			editsTransport: "json",
			multipartImageField: "image",
		});
	});

	test("an explicit configured endpoint beats the environment", () => {
		clearEnv();
		process.env.DSH_IMAGE_BASE_URL = "https://env.example/v1/";
		const config = resolveConfig({ baseUrl: "https://config.example/v1/" });
		expect(config.baseUrl).toBe("https://config.example/v1");
		expect(config.baseUrlEnvironment).toBe("https://env.example/v1");
		expect(config.baseUrlSource).toBe("config");
	});

	test("the environment supplies the endpoint when config leaves it unset", () => {
		clearEnv();
		process.env.DSH_IMAGE_BASE_URL = "https://env.example/v1/";
		const config = resolveConfig();
		expect(config.baseUrl).toBe("https://env.example/v1");
		expect(config.baseUrlSource).toBe("environment");
	});

	test("a blank configured endpoint falls through to the environment", () => {
		clearEnv();
		process.env.DSH_IMAGE_BASE_URL = "https://env.example/v1";
		expect(resolveConfig({ baseUrl: "   " }).baseUrlSource).toBe("environment");
	});

	test("the config block keeps literal values while the environment is a fallback for the key", () => {
		clearEnv();
		process.env.DSH_IMAGE_API_KEY = "sk-dsh";
		process.env.DSH_IMAGE_MODEL = "gpt-image-2.5-sunburst";
		const config = resolveConfig({ apiKey: "sk-config", model: "gpt-image-2" });
		expect(config.apiKey).toBe("sk-config");
		expect(config.apiKeyEnvironment).toBe("sk-dsh");
		expect(config.model).toBe("gpt-image-2");
		expect(config.modelEnvironment).toBe("gpt-image-2.5-sunburst");
		expect(config.modelSource).toBe("config");
	});

	test("the environment supplies the model when config leaves it unset", () => {
		clearEnv();
		process.env.DSH_IMAGE_MODEL = "gpt-image-2.5-sunburst";
		const config = resolveConfig();
		expect(config.model).toBe("gpt-image-2.5-sunburst");
		expect(config.modelSource).toBe("environment");
	});

	test("a blank configured model falls through to the environment", () => {
		clearEnv();
		process.env.DSH_IMAGE_MODEL = "gpt-image-2.5-sunburst";
		expect(resolveConfig({ model: "  " }).modelSource).toBe("environment");
	});

	test("OPENAI_API_KEY is the environment key fallback", () => {
		clearEnv();
		process.env.OPENAI_API_KEY = "sk-openai";
		expect(resolveConfig().apiKeyEnvironment).toBe("sk-openai");
	});

	test("the key-file path defaults outside the profile and accepts overrides", () => {
		clearEnv();
		expect(resolveConfig().apiKeyFile).toBe(expandHome(DEFAULT_API_KEY_FILE));
		expect(resolveConfig({ apiKeyFile: "~/k.txt" }).apiKeyFile).toBe(`${process.env.HOME ?? ""}/k.txt`);
		process.env.DSH_IMAGE_API_KEY_FILE = "/run/secrets/openai";
		expect(resolveConfig({ apiKeyFile: "~/k.txt" }).apiKeyFile).toBe("/run/secrets/openai");
	});

	test("DSH_IMAGE_ENABLED=0 disables the tool", () => {
		clearEnv();
		process.env.DSH_IMAGE_ENABLED = "0";
		expect(resolveConfig().enabled).toBe(false);
	});

	test("an unusable timeout override is ignored", () => {
		clearEnv();
		process.env.DSH_IMAGE_TIMEOUT_MS = "soon";
		expect(resolveConfig({ timeoutMs: 12_000 }).timeoutMs).toBe(12_000);
	});

	test("edits transport defaults to JSON and accepts the multipart fallback", () => {
		clearEnv();
		expect(resolveConfig().editsTransport).toBe("json");
		process.env.DSH_IMAGE_EDITS_TRANSPORT = "multipart";
		expect(resolveConfig().editsTransport).toBe("multipart");
		process.env.DSH_IMAGE_EDITS_TRANSPORT = "carrier-pigeon";
		expect(resolveConfig().editsTransport).toBe("json");
	});

	test("the multipart field spelling is configurable for relays", () => {
		clearEnv();
		expect(resolveConfig().multipartImageField).toBe("image");
		expect(resolveConfig({ multipartImageField: "image[]" }).multipartImageField).toBe("image[]");
	});

	test("outputDir expands a leading home reference", () => {
		clearEnv();
		expect(resolveConfig({ outputDir: "~/pictures" }).outputDir).toBe(`${process.env.HOME ?? ""}/pictures`);
	});
});

describe("normalizeBaseUrl", () => {
	test("accepts http(s) endpoints and strips trailing slashes", () => {
		expect(normalizeBaseUrl(" https://api.openai.com/v1/ ")).toBe("https://api.openai.com/v1");
		expect(normalizeBaseUrl("http://127.0.0.1:3425/v1")).toBe("http://127.0.0.1:3425/v1");
	});

	test("rejects a malformed or non-http endpoint", () => {
		expect(() => normalizeBaseUrl("api.openai.com/v1")).toThrow(/http/);
		expect(() => normalizeBaseUrl("ftp://example.com/v1")).toThrow(/http/);
		expect(() => normalizeBaseUrl("")).toThrow(/http/);
	});
});

describe("helpers", () => {
	test("trimTrailingSlash keeps the path root intact", () => {
		expect(trimTrailingSlash("https://example.com/v1/")).toBe("https://example.com/v1");
		expect(trimTrailingSlash("https://example.com/v1")).toBe("https://example.com/v1");
	});

	test("expandHome leaves unrelated paths alone", () => {
		expect(expandHome("")).toBe("");
		expect(expandHome("/tmp/a")).toBe("/tmp/a");
		expect(expandHome("rel/a")).toBe("rel/a");
	});
});
