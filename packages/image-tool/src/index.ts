/**
 * dsh-image-tool: DSH plugin surface. Registers one `generate_image` tool that
 * calls the OpenAI Images API (`/images/generations`, plus `/images/edits` when
 * reference images are given), writes every returned image to disk, and feeds
 * it back to the session both as a file path and as an image content block (so
 * a vision-capable model sees it and the Web UI renders it in the tool card).
 *
 * Wire this package into a DSH profile by adding its built bundle to the
 * profile's `package.json > dsh.profile.bundles` list.
 */
import { statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type {} from "@deepseek-ai/dsh-host-webserver";
import type {} from "@deepseek-ai/dsh-settings";
import {
	defineTool,
	type ContentBlock,
	type Context,
	type ImageAttachmentRef,
	type ToolRunContext,
} from "./deps.js";
import { ToolError, throwIfAborted } from "./errors.js";
import {
	imageToolConfigSchema,
	resolveConfig,
	type Config as PluginConfig,
	type ImageToolConfig,
} from "./config.js";
import { resolveApiKey } from "./key-store.js";
import { createSettingsHandler, ROUTE_PREFIX, type SettingsWriter } from "./settings-api.js";
import {
	mediaTypeForPath,
	requestImages,
	type ImageRequest,
	type OutputFormat,
	type ReferenceImage,
	type ReferenceMediaType,
} from "./api.js";
import { extensionFor, planDestinations, resolveToCwd } from "./paths.js";

export const name = "dsh-image-tool";
export const inject = ["tools", "attachments"];
export const Config = imageToolConfigSchema;

export { resolveApiKey } from "./key-store.js";

/** One generated image as reported back to the model and the UI. */
export interface GeneratedImageResult {
	path: string;
	mediaType: ReferenceMediaType;
	bytes: number;
	width: number;
	height: number;
	attachment: ImageAttachmentRef;
	revisedPrompt?: string;
}

/** The tool's canonical result value. */
export interface ImageToolValue {
	ok: boolean;
	model: string;
	images?: GeneratedImageResult[];
	message?: string;
}

interface ToolServices {
	attachments: {
		saveImages(inputs: readonly {
			data: Uint8Array;
			mediaType: ReferenceMediaType;
			name?: string;
		}[]): Promise<ImageAttachmentRef[]>;
	};
}

const MAX_IMAGES_PER_CALL = 10;
const MAX_REFERENCE_IMAGES = 16;

/** Runtime argument shape (validated by the schema below). */
export interface GenerateImageArgs {
	prompt: string;
	reference_images?: string[];
	model?: string;
	size?: string;
	quality?: string;
	background?: string;
	output_format?: OutputFormat;
	output_compression?: number;
	moderation?: string;
	n?: number;
	dest?: string;
}

/** Author-facing parameter schema (dsh-tools ValueSchemaSpec DSL). */
const parameters = {
	prompt: {
		type: "string" as const,
		required: true as const,
		description: "Text description of the image to generate or the edit to perform. Be specific about subject, style, composition, lighting, and any text that must appear; quote literal text exactly, since small text is the weakest part of these models.",
	},
	reference_images: {
		type: "array" as const,
		items: { type: "string" as const },
		description: `Paths to existing images (absolute, or relative to the session directory) used as visual references — up to ${MAX_REFERENCE_IMAGES}. Providing any switches the call to the edits endpoint, where the model reads the images themselves far more faithfully than prose. PNG, JPEG, and WebP are accepted.`,
	},
	model: {
		type: "string" as const,
		description: "Model id overriding the configured default (gpt-image-2.5-flare). gpt-image-2.5-sunburst is the most precise editor, gpt-image-2 adds high-resolution and wide-aspect output. The retired gpt-image-1 and dall-e models return HTTP 410.",
	},
	size: {
		type: "string" as const,
		description: "Output size: auto, 1024x1024, 1536x1024, or 1024x1536, or any WIDTHxHEIGHT the model accepts (2.x models allow arbitrary sizes within provider limits, both sides multiples of 16). Omit for the provider default.",
	},
	quality: {
		type: "string" as const,
		description: "Quality tier: auto, low, medium, high; the 2.5 models also accept xhigh and max. Higher tiers cost more and are slower (a complex high-quality generation can take two minutes).",
	},
	background: {
		type: "string" as const,
		enum: ["auto" as const, "transparent" as const, "opaque" as const],
		description: "Background handling. transparent requires an alpha-capable output_format (png or webp).",
	},
	output_format: {
		type: "string" as const,
		enum: ["png" as const, "jpeg" as const, "webp" as const],
		description: "Encoding of the returned file. jpeg and webp cannot carry transparency.",
	},
	output_compression: {
		type: "integer" as const,
		description: "Compression level 0-100 for jpeg/webp output (100 = maximum quality). Omit for the provider default.",
	},
	moderation: {
		type: "string" as const,
		enum: ["auto" as const, "low" as const],
		description: "Provider content-filter strength; low relaxes it. Blocked prompts must be rewritten, not retried unchanged.",
	},
	n: {
		type: "integer" as const,
		description: `How many images to generate in one call, 1-${MAX_IMAGES_PER_CALL}; each image is saved as its own file.`,
	},
	dest: {
		type: "string" as const,
		description: "Where to save: an existing directory (or a path ending in a separator) or a file path. Relative paths resolve against the session directory. Omit to use the configured output directory and a generated file name.",
	},
};

/** Model-facing result content: a text summary plus one image block per file. */
function renderResult(value: ImageToolValue): ContentBlock[] {
	const blocks: ContentBlock[] = [];
	const images = value.images ?? [];
	if (images.length > 0) {
		const lines = images.map((image, index) => {
			const revised = image.revisedPrompt === undefined ? "" : ` (provider revised the prompt: ${image.revisedPrompt})`;
			return `${index + 1}. ${image.path} — ${image.width}x${image.height}px, ${image.mediaType}, ${image.bytes} bytes${revised}`;
		});
		blocks.push({
			type: "text",
			text: `Generated ${images.length} image${images.length === 1 ? "" : "s"} with ${value.model}:\n${lines.join("\n")}`,
		});
		for (const image of images) blocks.push({ type: "image", attachment: image.attachment });
	} else if (value.message) {
		blocks.push({ type: "text", text: value.message });
	}
	return blocks;
}

/** Exported so the contract test can validate real result objects against the declared schema. */
export const outputSchema = {
	type: "object" as const,
	additionalProperties: false as const,
	properties: {
		ok: { type: "boolean" as const, required: true as const },
		model: { type: "string" as const, required: true as const },
		message: { type: "string" as const },
		images: {
			type: "array" as const,
			items: {
				type: "object" as const,
				additionalProperties: false as const,
				properties: {
					path: { type: "string" as const, required: true as const },
					mediaType: { type: "string" as const, required: true as const },
					bytes: { type: "integer" as const, required: true as const },
					width: { type: "integer" as const, required: true as const },
					height: { type: "integer" as const, required: true as const },
					revisedPrompt: { type: "string" as const },
					attachment: {
						type: "object" as const,
						additionalProperties: false as const,
						properties: {
							attachmentId: { type: "string" as const, required: true as const },
							mediaType: { type: "string" as const, required: true as const },
							bytes: { type: "integer" as const, required: true as const },
							width: { type: "integer" as const, required: true as const },
							height: { type: "integer" as const, required: true as const },
							name: { type: "string" as const },
						},
					},
				},
			},
		},
	},
};

/** Resolve the calling session's working directory, falling back to the process cwd. */
function sessionCwd(exec: ToolRunContext): string {
	const header = exec.agent?.session?.header as { cwd?: string } | undefined;
	return header?.cwd ?? process.cwd();
}

/** Read every reference image from disk, rejecting unsupported containers. */
async function loadReferences(
	paths: readonly string[] | undefined,
	cwd: string,
	signal: AbortSignal,
): Promise<ReferenceImage[]> {
	if (paths === undefined || paths.length === 0) return [];
	if (paths.length > MAX_REFERENCE_IMAGES) {
		throw new ToolError(`at most ${MAX_REFERENCE_IMAGES} reference images are accepted per call (got ${paths.length})`);
	}
	const references: ReferenceImage[] = [];
	for (const rawPath of paths) {
		throwIfAborted(signal);
		const absolute = resolveToCwd(rawPath, cwd);
		let bytes: Uint8Array;
		try {
			bytes = new Uint8Array(await readFile(absolute, { signal }));
		} catch (error) {
			throw new ToolError(`cannot read reference image "${rawPath}": ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
		if (bytes.byteLength === 0) throw new ToolError(`reference image "${rawPath}" is empty`);
		references.push({
			bytes,
			mediaType: mediaTypeForPath(absolute, bytes),
			filename: basename(absolute),
		});
	}
	return references;
}

/** Reject request combinations the provider would only report after a long round trip. */
function assertSupportedCombination(args: GenerateImageArgs): void {
	if (args.background === "transparent" && args.output_format === "jpeg") {
		throw new ToolError("transparent backgrounds need output_format png or webp; jpeg cannot carry alpha");
	}
	if (args.output_compression !== undefined && (args.output_compression < 0 || args.output_compression > 100)) {
		throw new ToolError("output_compression must be between 0 and 100");
	}
}

/** The profile entry id the settings service addresses; the bundle patch fixes it. */
function settingsNamespace(ctx: Context): string {
	const entry = (ctx.fiber as { entry?: { options?: { id?: string } } } | undefined)?.entry;
	return entry?.options?.id ?? "dsh-image-tool";
}

/** Read the volatile endpoint reference, tolerating a plain string in direct construction. */
function endpointOf(value: PluginConfig["baseUrl"]): string {
	const candidate = value as unknown as { get?: () => unknown };
	if (typeof candidate === "object" && candidate !== null && typeof candidate.get === "function") {
		return String(candidate.get() ?? "");
	}
	return typeof value === "string" ? value : "";
}

export function apply(ctx: Context, config: PluginConfig): (() => void) | void {
	const current = (): ImageToolConfig => resolveConfig({
		enabled: config.enabled,
		apiKey: config.apiKey,
		apiKeyFile: config.apiKeyFile,
		baseUrl: endpointOf(config.baseUrl),
		model: config.model.get(),
		outputDir: config.outputDir,
		timeoutMs: config.timeoutMs,
		editsTransport: config.editsTransport,
		multipartImageField: config.multipartImageField,
	});
	const settings: ImageToolConfig = current();
	if (!settings.enabled) return;
	const tools = ctx.get("tools");
	const attachments = ctx.get("attachments") as ToolServices["attachments"] | undefined;
	if (!tools || !attachments) return;

	// The settings card needs the host web server; a CLI-only composition keeps
	// the tool and simply has no card.
	ctx.inject(["webServer"], (webCtx) => {
		webCtx.effect(() => webCtx.webServer.register({
			kind: "prefix",
			path: ROUTE_PREFIX,
			handler: createSettingsHandler({
				current,
				namespace: () => settingsNamespace(ctx),
				settings: () => ctx.get("settings") as SettingsWriter | undefined,
			}),
		}), "dsh-image-tool: settings routes");
	});

	tools.register(
		defineTool({
			name: "generate_image",
			description: [
				"Generate or edit one or more raster images from a text prompt through the OpenAI Images API",
				"(`/images/generations`, or `/images/edits` when `reference_images` are supplied).",
				"Every result is written to disk and also returned as an image content block: the saved paths are in the",
				"text result, and a vision-capable model sees the images themselves, so inspect the output before reporting",
				"success. Generation is slow (tens of seconds, up to two minutes for complex high-quality work) and metered,",
				"so call it when the user actually asked for an image rather than speculatively. When the user supplies or",
				"names existing images, pass them as reference_images instead of describing them in prose.",
			].join(" "),
			parameters,
			timeoutMs: settings.timeoutMs,
			output: {
				schema: outputSchema,
				render(_renderedArgs: unknown, rawValue: unknown): ContentBlock[] {
					return renderResult(rawValue as ImageToolValue);
				},
			},
			presentCall(args: GenerateImageArgs) {
				const prompt = args.prompt.length > 72 ? `${args.prompt.slice(0, 71)}…` : args.prompt;
				return {
					card: "generic",
					title: `Generate image: ${prompt}`,
					kind: "other",
					rawInput: {
						model: args.model ?? current().model,
						...(args.size === undefined ? {} : { size: args.size }),
						...(args.quality === undefined ? {} : { quality: args.quality }),
						...(args.n === undefined ? {} : { n: args.n }),
						...(args.reference_images === undefined ? {} : { references: args.reference_images.length }),
					},
				};
			},
			async execute(args: GenerateImageArgs, exec: ToolRunContext): Promise<ImageToolValue> {
				throwIfAborted(exec.signal);
				const prompt = args.prompt.trim();
				if (prompt === "") throw new ToolError("prompt must not be empty");
				const live = current();
				const apiKey = await resolveApiKey(live);
				if (apiKey === "") {
					throw new ToolError(live.apiKeyFile === ""
						? "no images API key configured: set DSH_IMAGE_API_KEY (or OPENAI_API_KEY), or configure the key in the plugin's settings card"
						: `no images API key configured: set DSH_IMAGE_API_KEY (or OPENAI_API_KEY), or write the key into ${live.apiKeyFile} (the plugin's settings card does this)`);
				}
				assertSupportedCombination(args);
				const cwd = sessionCwd(exec);
				const requested = args.n ?? 1;
				const count = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), MAX_IMAGES_PER_CALL) : 1;
				const model = args.model?.trim() || live.model;
				const references = await loadReferences(args.reference_images, cwd, exec.signal);
				const request: ImageRequest = {
					prompt,
					model,
					count,
					...(args.size === undefined ? {} : { size: args.size }),
					...(args.quality === undefined ? {} : { quality: args.quality }),
					...(args.background === undefined ? {} : { background: args.background }),
					...(args.output_format === undefined ? {} : { outputFormat: args.output_format }),
					...(args.output_compression === undefined ? {} : { outputCompression: args.output_compression }),
					...(args.moderation === undefined ? {} : { moderation: args.moderation }),
					...(references.length === 0 ? {} : { references }),
				};
				const generated = await requestImages(request, {
					apiKey,
					baseUrl: live.baseUrl,
					timeoutMs: live.timeoutMs,
					editsTransport: live.editsTransport,
					multipartImageField: live.multipartImageField,
					signal: exec.signal,
				});
				const extension = extensionFor(formatForMediaType(generated[0]!.mediaType));
				const destinations = planDestinations({
					dest: args.dest,
					cwd,
					count: generated.length,
					extension,
					defaultDir: live.outputDir,
					isDirectory: (absolutePath) => isDirectorySync(absolutePath),
				});
				const images: GeneratedImageResult[] = [];
				for (const [index, image] of generated.entries()) {
					throwIfAborted(exec.signal);
					const destination = destinations[index]!;
					await mkdir(dirname(destination), { recursive: true });
					await writeFile(destination, image.bytes);
					const [attachment] = await attachments.saveImages([{
						data: image.bytes,
						mediaType: image.mediaType,
						name: basename(destination),
					}]);
					if (attachment === undefined) throw new ToolError("internal: image attachment store returned no reference");
					images.push({
						path: destination,
						mediaType: image.mediaType,
						bytes: image.bytes.byteLength,
						width: attachment.width,
						height: attachment.height,
						attachment,
						...(image.revisedPrompt === undefined ? {} : { revisedPrompt: image.revisedPrompt }),
					});
				}
				return { ok: true, model, images };
			},
		}),
	);
}

/** Map a decoded image media type to the output format name used for extensions. */
function formatForMediaType(mediaType: ReferenceMediaType): OutputFormat {
	switch (mediaType) {
		case "image/png": return "png";
		case "image/jpeg": return "jpeg";
		case "image/webp": return "webp";
	}
}

/** Synchronous directory probe for destination planning (never throws). */
function isDirectorySync(absolutePath: string): boolean {
	try {
		return statSync(absolutePath).isDirectory();
	} catch {
		return false;
	}
}
