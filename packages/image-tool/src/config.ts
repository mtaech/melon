/**
 * Plugin + tool configuration for dsh-image-tool. The endpoint is a volatile
 * field so the settings page can change it while the plugin runs; the key
 * stays out of configuration: either `apiKeyFile` (rewritten per call by the
 * settings page) or the environment.
 */
import type { Volatile } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";

export const DEFAULT_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_MODEL = "gpt-image-2.5-flare";
export const DEFAULT_TIMEOUT_MS = 300_000;
export const DEFAULT_API_KEY_FILE = "~/.dsh/image-tool.key";

export const imageToolConfigSchema = z.object({
	enabled: z.boolean().default(true),
	apiKey: z.string().default(""),
	apiKeyFile: z.string().default(DEFAULT_API_KEY_FILE),
	// Volatile: a settings-page write commits into the running reference and the
	// next call reads it, instead of remounting the plugin.
	baseUrl: z.string().volatile(),
	model: z.string().volatile(),
	outputDir: z.string().default(""),
	timeoutMs: z.number().default(DEFAULT_TIMEOUT_MS),
	editsTransport: z.union([z.const("json"), z.const("multipart")]).default("json"),
	multipartImageField: z.union([z.const("image"), z.const("image[]")]).default("image"),
});

/** The parsed config Cordis hands `apply`: the volatile endpoint arrives as a reference. */
export interface Config {
	enabled: boolean;
	apiKey: string;
	apiKeyFile: string;
	baseUrl: Volatile<string | undefined>;
	model: Volatile<string | undefined>;
	outputDir: string;
	timeoutMs: number;
	editsTransport: EditsTransportName;
	multipartImageField: MultipartImageFieldName;
}

export type EditsTransportName = "json" | "multipart";
export type MultipartImageFieldName = "image" | "image[]";

/** Author-facing (un-parsed) config surface; also what the environment overrides. */
export interface ImageToolConfigInput {
	enabled?: boolean;
	apiKey?: string;
	/** Path to a file holding the API key; read on every call, so the key stays out of the profile config. */
	apiKeyFile?: string;
	baseUrl?: string;
	model?: string;
	outputDir?: string;
	timeoutMs?: number;
	/** Wire shape for reference-image (edits) requests: `json` or `multipart`. */
	editsTransport?: EditsTransportName;
	/** Multipart form field for reference files; OpenAI-compatible relays disagree between `image` and `image[]`. */
	multipartImageField?: MultipartImageFieldName;
}

/** The effective settings for one call: config block merged with the environment. */
export interface ImageToolConfig {
	enabled: boolean;
	/** Literal key from the config block (legacy); the settings card uses the key file. */
	apiKey: string;
	/** Key supplied by the launch environment; a fallback behind the config block and the key file. */
	apiKeyEnvironment: string | undefined;
	apiKeyFile: string;
	/** Effective endpoint: config block, then environment, then the built-in default. */
	baseUrl: string;
	/** Environment endpoint, when one is set (it still loses to an explicit config value). */
	baseUrlEnvironment: string | undefined;
	/** Where the effective endpoint came from. */
	baseUrlSource: "config" | "environment" | "default";
	/** Effective model: config block, then environment, then the built-in default. */
	model: string;
	/** Environment model, when one is set (it still loses to an explicit config value). */
	modelEnvironment: string | undefined;
	/** Where the effective model came from. */
	modelSource: "config" | "environment" | "default";
	outputDir: string;
	timeoutMs: number;
	editsTransport: EditsTransportName;
	multipartImageField: MultipartImageFieldName;
}

/** Merge environment overrides onto the config block. */
export function resolveConfig(input: Partial<ImageToolConfigInput> = {}): ImageToolConfig {
	return {
		enabled: envFlag("DSH_IMAGE_ENABLED", input.enabled ?? true),
		// An explicit DSH_IMAGE_API_KEY beats the profile's config block, which in
		// turn beats the ambient OPENAI_API_KEY.
		apiKey: input.apiKey ?? "",
		apiKeyEnvironment: envValue("DSH_IMAGE_API_KEY") ?? envValue("OPENAI_API_KEY"),
		apiKeyFile: expandHome(envValue("DSH_IMAGE_API_KEY_FILE") || input.apiKeyFile || DEFAULT_API_KEY_FILE),
		...resolveBaseUrl(input.baseUrl),
		...resolveModel(input.model),
		outputDir: expandHome(envValue("DSH_IMAGE_OUTPUT_DIR") || input.outputDir || ""),
		timeoutMs: envNumber("DSH_IMAGE_TIMEOUT_MS") ?? input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		editsTransport: transport(envValue("DSH_IMAGE_EDITS_TRANSPORT") ?? input.editsTransport),
		multipartImageField: imageField(envValue("DSH_IMAGE_MULTIPART_FIELD") ?? input.multipartImageField),
	};
}

/**
 * Merge the model id from the config block, the environment, and the default.
 * An explicit config value wins so a settings-card save never reads as ignored.
 */
function resolveModel(
	configured: string | undefined,
): Pick<ImageToolConfig, "model" | "modelEnvironment" | "modelSource"> {
	const environment = envValue("DSH_IMAGE_MODEL");
	if (configured !== undefined && configured.trim() !== "") {
		return { model: configured.trim(), modelEnvironment: environment, modelSource: "config" };
	}
	if (environment !== undefined) {
		return { model: environment, modelEnvironment: environment, modelSource: "environment" };
	}
	return { model: DEFAULT_MODEL, modelEnvironment: environment, modelSource: "default" };
}

/**
 * Merge the endpoint from the config block, the environment, and the default.
 * An explicit config value wins so a settings-card save never reads as ignored.
 */
function resolveBaseUrl(
	configured: string | undefined,
): Pick<ImageToolConfig, "baseUrl" | "baseUrlEnvironment" | "baseUrlSource"> {
	const environment = envValue("DSH_IMAGE_BASE_URL");
	const baseUrlEnvironment = environment === undefined ? undefined : trimTrailingSlash(environment);
	if (configured !== undefined && configured.trim() !== "") {
		return { baseUrl: trimTrailingSlash(configured.trim()), baseUrlEnvironment, baseUrlSource: "config" };
	}
	if (baseUrlEnvironment !== undefined) {
		return { baseUrl: baseUrlEnvironment, baseUrlEnvironment, baseUrlSource: "environment" };
	}
	return { baseUrl: DEFAULT_BASE_URL, baseUrlEnvironment, baseUrlSource: "default" };
}

/**
 * Normalize a settings-page endpoint: absolute http(s), no trailing slash.
 * @param value - the typed endpoint.
 * @returns the normalized endpoint.
 * @throws Error naming the accepted form when the value is not a usable URL.
 */
export function normalizeBaseUrl(value: string): string {
	const trimmed = value.trim();
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error("endpoint 必须是完整的 http(s) URL，例如 https://api.openai.com/v1");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("endpoint 只支持 http 和 https");
	}
	return trimTrailingSlash(trimmed);
}

function transport(value: string | undefined): EditsTransportName {
	return value === "multipart" ? "multipart" : "json";
}

function imageField(value: string | undefined): MultipartImageFieldName {
	return value === "image[]" ? "image[]" : "image";
}

function envValue(name: string): string | undefined {
	const raw = process.env[name]?.trim();
	return raw ? raw : undefined;
}

function envNumber(name: string): number | undefined {
	const raw = envValue(name);
	if (raw === undefined) return undefined;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function envFlag(name: string, fallback: boolean): boolean {
	const raw = process.env[name];
	if (raw === undefined) return fallback;
	const value = raw.trim().toLowerCase();
	if (value === "" || value === "0" || value === "false" || value === "no" || value === "off") return false;
	return true;
}

export function trimTrailingSlash(url: string): string {
	return url.endsWith("/") ? url.replace(/\/+$/, "") : url;
}

export function expandHome(p: string): string {
	if (!p) return p;
	if (p === "~") return process.env.HOME ?? p;
	if (p.startsWith("~/")) return `${process.env.HOME ?? ""}${p.slice(1)}`;
	return p;
}
