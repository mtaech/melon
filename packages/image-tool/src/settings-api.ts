/**
 * Host routes backing the browser settings card: read the effective endpoint
 * and key state, write the endpoint through the profile's settings service
 * (volatile, applied live), and store or clear the API key in its own file.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { DEFAULT_BASE_URL, DEFAULT_MODEL, normalizeBaseUrl, type ImageToolConfig } from "./config.js";
import { deleteKeyFile, keyFileConfigured, writeKeyFile } from "./key-store.js";

/** Every route of this plugin lives under this prefix. */
export const ROUTE_PREFIX = "/plugins/dsh-image-tool/api";

/** The settings service is the only writer that persists live configuration. */
export interface SettingsWriter {
	mutate(ns: string, ops: readonly SettingsPathOp[]): Promise<void>;
}

/** One path-addressed settings write, as the settings service accepts it. */
export type SettingsPathOp =
	| { readonly op: "set"; readonly path: readonly string[]; readonly value: unknown }
	| { readonly op: "unset"; readonly path: readonly string[] };

/** Who the saved endpoint belongs to and how to read/apply it. */
export interface SettingsApiDeps {
	/** Effective settings for the next call (config block merged with the environment). */
	current: () => ImageToolConfig;
	/** The profile entry id the settings service addresses. */
	namespace: () => string;
	/** The host settings service, when this deployment composes one. */
	settings: () => SettingsWriter | undefined;
}

/** What the card renders: endpoint, model, key presence (never the key). */
export interface SettingsPayload {
	baseUrl: string;
	baseUrlSource: "config" | "environment" | "default";
	defaultBaseUrl: string;
	/** The environment endpoint, shown so a save that overrides it is an informed one. */
	baseUrlEnvironment: string | null;
	model: string;
	modelSource: "config" | "environment" | "default";
	defaultModel: string;
	/** The environment model, shown so a save that overrides it is an informed one. */
	modelEnvironment: string | null;
	apiKey: {
		configured: boolean;
		source: "environment" | "config" | "file" | "none";
		file: string;
	};
	/** False when this deployment has no settings service, so the endpoint cannot be saved. */
	settingsWritable: boolean;
}

/** Read the state the settings card shows. */
export async function settingsPayload(deps: SettingsApiDeps): Promise<SettingsPayload> {
	const settings = deps.current();
	let source: SettingsPayload["apiKey"]["source"] = "none";
	if (settings.apiKey !== "") source = "config";
	else if (await keyFileConfigured(settings.apiKeyFile)) source = "file";
	else if (settings.apiKeyEnvironment !== undefined) source = "environment";
	return {
		baseUrl: settings.baseUrl,
		baseUrlSource: settings.baseUrlSource,
		defaultBaseUrl: DEFAULT_BASE_URL,
		baseUrlEnvironment: settings.baseUrlEnvironment ?? null,
		model: settings.model,
		modelSource: settings.modelSource,
		defaultModel: DEFAULT_MODEL,
		modelEnvironment: settings.modelEnvironment ?? null,
		apiKey: {
			configured: source !== "none",
			source,
			file: settings.apiKeyFile,
		},
		settingsWritable: deps.settings() !== undefined,
	};
}

/** Settings-card fields that live in the profile's volatile configuration. */
export interface SettingsPatch {
	/** New endpoint; null resets to the inherited value, undefined leaves it untouched. */
	readonly baseUrl?: string | null;
	/** New model id; null resets to the inherited value, undefined leaves it untouched. */
	readonly model?: string | null;
}

/**
 * Save or reset the editable fields through the settings service. One mutate
 * carries every field so a partial save never clears the untouched one.
 * @param deps - settings bindings.
 * @param patch - fields to write; null resets, undefined skips.
 * @throws Error when the deployment has no settings service or a value is unusable.
 */
export async function saveConfig(deps: SettingsApiDeps, patch: SettingsPatch): Promise<void> {
	const settings = deps.settings();
	if (settings === undefined) {
		throw new Error("当前部署没有设置服务，无法保存；请改用环境变量或配置文件");
	}
	const ops: SettingsPathOp[] = [];
	if (patch.baseUrl !== undefined) {
		ops.push(patch.baseUrl === null || patch.baseUrl.trim() === ""
			? { op: "unset", path: ["baseUrl"] }
			: { op: "set", path: ["baseUrl"], value: normalizeBaseUrl(patch.baseUrl) });
	}
	if (patch.model !== undefined) {
		const value = patch.model === null ? "" : patch.model.trim();
		if (value === "") ops.push({ op: "unset", path: ["model"] });
		else if (value.length > 200) throw new Error("模型名过长");
		else ops.push({ op: "set", path: ["model"], value });
	}
	if (ops.length === 0) return;
	await settings.mutate(deps.namespace(), ops);
}

/**
 * Store a new API key in the key file.
 * @throws Error when the key is blank.
 */
export async function saveApiKey(deps: SettingsApiDeps, key: string): Promise<void> {
	await writeKeyFile(deps.current().apiKeyFile, key);
}

/** Remove the stored API key file. */
export async function clearApiKey(deps: SettingsApiDeps): Promise<void> {
	await deleteKeyFile(deps.current().apiKeyFile);
}

const MAX_BODY_BYTES = 64 * 1024;

/**
 * Build the Node HTTP handler for the settings routes.
 * @param deps - settings bindings.
 * @returns a handler for `ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler })`.
 */
export function createSettingsHandler(deps: SettingsApiDeps) {
	return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		try {
			// A prefix route receives the full pathname, not the suffix.
			const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
			if (pathname === `${ROUTE_PREFIX}/config` && req.method === "GET") {
				send(res, 200, await settingsPayload(deps));
				return;
			}
			if (pathname === `${ROUTE_PREFIX}/config` && req.method === "PUT") {
				const body = await readJsonBody(req);
				await saveConfig(deps, {
					...(readOptionalField(body, "baseUrl")),
					...(readOptionalField(body, "model")),
				});
				send(res, 200, await settingsPayload(deps));
				return;
			}
			if (pathname === `${ROUTE_PREFIX}/key` && req.method === "PUT") {
				const body = await readJsonBody(req);
				const value = body["apiKey"];
				if (typeof value !== "string") throw new Error("apiKey 必须是字符串");
				await saveApiKey(deps, value);
				send(res, 200, await settingsPayload(deps));
				return;
			}
			if (pathname === `${ROUTE_PREFIX}/key` && req.method === "DELETE") {
				await clearApiKey(deps);
				send(res, 200, await settingsPayload(deps));
				return;
			}
			send(res, 404, { error: "not found" });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const status = /设置服务/.test(message) ? 409 : 400;
			send(res, status, { error: message });
		}
	};
}

/** Read one optional `string | null` field, rejecting any other JSON type. */
function readOptionalField(body: Record<string, unknown>, name: string): Record<string, string | null> {
	if (!Object.hasOwn(body, name)) return {};
	const value = body[name];
	if (value === null || typeof value === "string") return { [name]: value };
	throw new Error(`${name} 必须是字符串或 null`);
}

function send(res: ServerResponse, status: number, body: unknown): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(payload),
	});
	res.end(payload);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => {
			size += chunk.byteLength;
			if (size > MAX_BODY_BYTES) {
				reject(new Error("请求体过大"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8").trim();
			if (text === "") {
				resolve({});
				return;
			}
			try {
				const parsed: unknown = JSON.parse(text);
				resolve(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
					? parsed as Record<string, unknown>
					: {});
			} catch {
				reject(new Error("请求体不是合法 JSON"));
			}
		});
		req.on("error", reject);
	});
}
