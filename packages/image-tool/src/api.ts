/**
 * OpenAI Images API client: request building, transport, and error mapping.
 * Both the JSON and multipart shapes are supported for edits; generations are
 * JSON only. Pure builders are exported so the smoke test and unit tests can
 * check the wire shape without network access.
 */
import { ToolAbortError, ToolError, throwIfAborted } from "./errors.js";

export type OutputFormat = "png" | "jpeg" | "webp";
export type ReferenceMediaType = "image/png" | "image/jpeg" | "image/webp";
export type EditsTransport = "json" | "multipart";
export type MultipartImageField = "image" | "image[]";

/** One reference image sent to the edits endpoint. */
export interface ReferenceImage {
	readonly bytes: Uint8Array;
	readonly mediaType: ReferenceMediaType;
	readonly filename: string;
}

/** Caller-facing request, already resolved against config defaults. */
export interface ImageRequest {
	readonly prompt: string;
	readonly model: string;
	readonly count: number;
	readonly size?: string;
	readonly quality?: string;
	readonly background?: string;
	readonly outputFormat?: OutputFormat;
	readonly outputCompression?: number;
	readonly moderation?: string;
	readonly references?: readonly ReferenceImage[];
}

/** Transport settings for one request. */
export interface ApiOptions {
	readonly apiKey: string;
	readonly baseUrl: string;
	readonly timeoutMs: number;
	readonly editsTransport?: EditsTransport;
	readonly multipartImageField?: MultipartImageField;
	readonly signal?: AbortSignal;
}

/** One decoded result image plus the provider's own metadata for it. */
export interface GeneratedImage {
	readonly bytes: Uint8Array;
	readonly mediaType: ReferenceMediaType;
	readonly revisedPrompt?: string;
}

const IMAGE_FETCH_TIMEOUT_MS = 60_000;

/**
 * Build the JSON body of `POST /images/generations`. Optional fields are
 * omitted when the caller left them unset so the provider applies its own
 * defaults; every current GPT Image model accepts all of them.
 */
export function buildGenerationBody(request: ImageRequest): Record<string, unknown> {
	const body: Record<string, unknown> = {
		model: request.model,
		prompt: request.prompt,
		n: request.count,
	};
	if (request.size !== undefined) body.size = request.size;
	if (request.quality !== undefined) body.quality = request.quality;
	if (request.background !== undefined) body.background = request.background;
	if (request.outputFormat !== undefined) body.output_format = request.outputFormat;
	if (request.outputCompression !== undefined) body.output_compression = request.outputCompression;
	if (request.moderation !== undefined) body.moderation = request.moderation;
	return body;
}

/** Build the JSON body of `POST /images/edits` (data-URL reference images). */
export function buildEditJsonBody(request: ImageRequest): Record<string, unknown> {
	const body = buildGenerationBody(request);
	body.images = (request.references ?? []).map((reference) => ({
		image_url: `data:${reference.mediaType};base64,${Buffer.from(reference.bytes).toString("base64")}`,
	}));
	return body;
}

/**
 * Build the multipart form of `POST /images/edits`, the traditional shape
 * that OpenAI-compatible relays implement.
 * @param request - resolved request parameters.
 * @param imageField - form field carrying the files; proxies disagree between `image` and `image[]`.
 */
export function buildEditForm(request: ImageRequest, imageField: MultipartImageField = "image"): FormData {
	const form = new FormData();
	form.append("model", request.model);
	form.append("prompt", request.prompt);
	form.append("n", String(request.count));
	if (request.size !== undefined) form.append("size", request.size);
	if (request.quality !== undefined) form.append("quality", request.quality);
	if (request.background !== undefined) form.append("background", request.background);
	if (request.outputFormat !== undefined) form.append("output_format", request.outputFormat);
	if (request.outputCompression !== undefined) form.append("output_compression", String(request.outputCompression));
	if (request.moderation !== undefined) form.append("moderation", request.moderation);
	for (const reference of request.references ?? []) {
		const blob = new Blob([reference.bytes], { type: reference.mediaType });
		form.append(imageField, blob, reference.filename);
	}
	return form;
}

/**
 * Send one generation or edit request and decode every returned image.
 * @param request - resolved request parameters.
 * @param options - endpoint, credential, deadline, and cancellation.
 * @returns decoded images in provider order.
 */
export async function requestImages(
	request: ImageRequest,
	options: ApiOptions,
): Promise<GeneratedImage[]> {
	throwIfAborted(options.signal);
	const edits = request.references !== undefined && request.references.length > 0;
	const url = edits ? `${options.baseUrl}/images/edits` : `${options.baseUrl}/images/generations`;
	const headers: Record<string, string> = { Authorization: `Bearer ${options.apiKey}` };
	let body: BodyInit;
	if (!edits) {
		headers["Content-Type"] = "application/json";
		body = JSON.stringify(buildGenerationBody(request));
	} else if ((options.editsTransport ?? "json") === "multipart") {
		body = buildEditForm(request, options.multipartImageField ?? "image");
	} else {
		headers["Content-Type"] = "application/json";
		body = JSON.stringify(buildEditJsonBody(request));
	}
	const signal = mergeSignals(options.signal, AbortSignal.timeout(options.timeoutMs));
	const response = await fetchWithAbort(url, { method: "POST", headers, body, signal }, options);
	const text = await response.text();
	if (!response.ok) throw new ToolError(describeHttpError(response.status, text));
	return decodeResponse(text, options);
}

/** Decode the provider's JSON response into image bytes, downloading URLs when needed. */
async function decodeResponse(text: string, options: ApiOptions): Promise<GeneratedImage[]> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new ToolError(`images API returned non-JSON response: ${clip(text)}`);
	}
	const record = asRecord(parsed);
	const data = Array.isArray(record?.data) ? record.data : undefined;
	if (data === undefined) throw new ToolError(`images API response has no data array: ${clip(text)}`);
	const images: GeneratedImage[] = [];
	for (const entry of data) {
		const item = asRecord(entry);
		if (item === null) continue;
		const revisedPrompt = typeof item.revised_prompt === "string" ? item.revised_prompt : undefined;
		if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
			const bytes = Uint8Array.from(Buffer.from(item.b64_json, "base64"));
			if (bytes.byteLength > 0) {
				images.push({ bytes, mediaType: sniffMediaType(bytes), ...(revisedPrompt === undefined ? {} : { revisedPrompt }) });
				continue;
			}
		}
		if (typeof item.url === "string" && item.url.length > 0) {
			const downloaded = await downloadImage(item.url, options);
			images.push({ ...downloaded, ...(revisedPrompt === undefined ? {} : { revisedPrompt }) });
		}
	}
	if (images.length === 0) throw new ToolError(`images API returned no usable image data: ${clip(text)}`);
	return images;
}

/** Download a provider-hosted image URL (relay responses that return URLs). */
async function downloadImage(url: string, options: ApiOptions): Promise<Omit<GeneratedImage, "revisedPrompt">> {
	const signal = mergeSignals(options.signal, AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS));
	const response = await fetchWithAbort(url, { method: "GET", signal }, options);
	if (!response.ok) throw new ToolError(`failed to download generated image: HTTP ${response.status}`);
	const buffer = new Uint8Array(await response.arrayBuffer());
	if (buffer.byteLength === 0) throw new ToolError("downloaded generated image is empty");
	const declared = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
	const mediaType = declared === "image/jpeg" || declared === "image/png" || declared === "image/webp"
		? declared
		: sniffMediaType(buffer);
	return { bytes: buffer, mediaType };
}

/** Identify a supported raster by its file signature. */
export function sniffMediaType(bytes: Uint8Array): ReferenceMediaType {
	const starts = (signature: readonly number[]) =>
		bytes.byteLength >= signature.length && signature.every((byte, index) => bytes[index] === byte);
	if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
	if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
	if (starts([0x52, 0x49, 0x46, 0x46]) && bytes.byteLength >= 12
		&& bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
		return "image/webp";
	}
	// Unknown containers are treated as PNG so the attachment store surfaces its
	// own decode error instead of this layer rejecting a valid new format.
	return "image/png";
}

/** Media type declared by a reference image path's extension, sniffed as a fallback. */
export function mediaTypeForPath(path: string, bytes: Uint8Array): ReferenceMediaType {
	const lower = path.toLowerCase();
	if (lower.endsWith(".png")) return "image/png";
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
	if (lower.endsWith(".webp")) return "image/webp";
	return sniffMediaType(bytes);
}

/** The provider error payload, narrowed from its JSON body. */
export interface ApiErrorBody {
	message?: string;
	type?: string;
	code?: string;
	moderationStage?: string;
	moderationCategories?: string[];
}

/** Narrow a provider error body without trusting any field. */
export function parseApiError(text: string): ApiErrorBody {
	const record = asRecord(safeJson(text));
	const error = asRecord(record?.error);
	if (error === null) return {};
	const details = asRecord(error.moderation_details);
	const categories = Array.isArray(details?.categories)
		? details.categories.filter((category): category is string => typeof category === "string")
		: undefined;
	return {
		...(typeof error.message === "string" ? { message: error.message } : {}),
		...(typeof error.type === "string" ? { type: error.type } : {}),
		...(typeof error.code === "string" ? { code: error.code } : {}),
		...(typeof details?.moderation_stage === "string" ? { moderationStage: details.moderation_stage } : {}),
		...(categories === undefined ? {} : { moderationCategories: categories }),
	};
}

/**
 * Turn a provider error response into a model-readable message that says what
 * to do next, not just what happened.
 * @param status - HTTP status.
 * @param text - raw response body.
 */
export function describeHttpError(status: number, text: string): string {
	const error = parseApiError(text);
	const detail = error.message === undefined || error.message.trim() === ""
		? clip(text)
		: clip(error.code === undefined ? error.message : `${error.message} [${error.code}]`);
	if (error.code === "moderation_blocked") {
		const stage = error.moderationStage === undefined ? "" : ` at the ${error.moderationStage} stage`;
		const categories = error.moderationCategories === undefined || error.moderationCategories.length === 0
			? ""
			: ` (categories: ${error.moderationCategories.join(", ")})`;
		return `the provider's safety system blocked this request${stage}${categories} (HTTP 400): ${detail}. Rewrite the prompt or replace the reference image; retrying unchanged is not allowed.`;
	}
	switch (status) {
		case 400:
			return `images API rejected the request (HTTP 400): ${detail}`;
		case 401:
			return `images API authentication failed (HTTP 401): ${detail}. Check DSH_IMAGE_API_KEY.`;
		case 403:
			return `images API refused access (HTTP 403): ${detail}. The organization may still need API Organization Verification for image models.`;
		case 404:
			return `images API endpoint or model not found (HTTP 404): ${detail}. Check DSH_IMAGE_BASE_URL and the model name.`;
		case 410:
			return `this image model or endpoint has been retired by the provider (HTTP 410): ${detail}. Switch to a current model such as gpt-image-2.5-flare.`;
		case 429:
			return `images API rate limit or quota exhausted (HTTP 429): ${detail}. Wait before retrying; do not retry a quota error in a loop.`;
		case 500:
			return `images API failed to generate the image (HTTP 500): ${detail}.`;
		case 503:
			return `images API is overloaded (HTTP 503): ${detail}. Retry later.`;
		default:
			return `images API request failed (HTTP ${status}): ${detail}`;
	}
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function clip(text: string, limit = 600): string {
	const flattened = text.replace(/\s+/g, " ").trim();
	return flattened.length <= limit ? flattened : `${flattened.slice(0, limit)}…`;
}

async function fetchWithAbort(url: string, init: RequestInit, options: ApiOptions): Promise<Response> {
	try {
		return await fetch(url, init);
	} catch (error) {
		if (options.signal?.aborted) throw new ToolAbortError(undefined, { cause: error });
		if (error instanceof Error && error.name === "TimeoutError") {
			throw new ToolError(`images API request timed out after ${options.timeoutMs} ms; raise DSH_IMAGE_TIMEOUT_MS or lower the quality/size`, { cause: error });
		}
		if (error instanceof ToolError || error instanceof ToolAbortError) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		const cause = error instanceof Error && error.cause instanceof Error && error.cause.message !== reason
			? ` (${error.cause.message})`
			: "";
		throw new ToolError(`images API request to ${hostOf(url)} failed: ${reason}${cause}`, { cause: error });
	}
}

/** Host of one request URL, safe to show in a model-facing error. */
function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return "the configured endpoint";
	}
}

function mergeSignals(first: AbortSignal | undefined, second: AbortSignal): AbortSignal {
	return first === undefined ? second : AbortSignal.any([first, second]);
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? value as Record<string, unknown>
		: null;
}
