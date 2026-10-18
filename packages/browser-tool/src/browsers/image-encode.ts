/**
 * Screenshot recompression core: the encode ladder shared by the in-process
 * path and the image worker subprocess.
 *
 * This is the only module in the package that touches Sharp, and it reaches
 * Sharp through a dynamic import, so a host that must not load the native
 * module (Electron on Linux) never links it. Both paths run this same ladder,
 * so they produce identical bytes for identical jobs.
 *
 * The ladder is ported verbatim from the previous in-process implementation in
 * `image.ts`: PNG/JPEG(/WebP) candidates at the target size, then a quality
 * ladder, then a dimension ladder, while the result stays over budget.
 */

/** Output encodings the ladder can produce. */
export type ImageFormat = "png" | "jpeg" | "webp";

/** Encoded image bytes beside the media type they were produced as. */
export interface EncodedImage {
	buffer: Uint8Array;
	mimeType: string;
}

/** One recompression job; every field except the source bytes travels as the worker frame header. */
export interface EncodeJob {
	/** Complete source image bytes (PNG or JPEG). */
	source: Uint8Array;
	/** Media type kept when every candidate fails and the source passes through. */
	sourceMime: string;
	/** Width the first pass encodes at, before the dimension ladder may shrink it. */
	targetWidth: number;
	/** Height the first pass encodes at, before the dimension ladder may shrink it. */
	targetHeight: number;
	/** Byte budget the result should fit; the smallest candidate is kept when none fits. */
	maxBytes: number;
	/** Quality of every first-pass candidate, and the base of the quality ladder. */
	jpegQuality: number;
	/** Whether WebP candidates are excluded, because the caller will not accept WebP. */
	excludeWebP: boolean;
}

type SharpFactory = (
	input?: Uint8Array | Buffer | string,
	options?: import("sharp").SharpOptions,
) => import("sharp").Sharp;

/** Whether the dynamic Sharp import succeeded; undefined until the first attempt. */
let sharpAvailable: boolean | undefined;

/**
 * Whether Sharp loaded in this process.
 * @returns true after a successful load, false after a failed one, undefined before the first attempt.
 */
export function sharpLoadState(): boolean | undefined {
	return sharpAvailable;
}

/** Load Sharp once, remembering a failure so a missing native module is reported only once. */
async function loadSharp(): Promise<SharpFactory | null> {
	if (sharpAvailable === false) return null;
	try {
		const mod = (await import("sharp")) as { default?: SharpFactory } & Record<string, unknown>;
		const factory = mod.default ?? (mod as unknown as SharpFactory);
		sharpAvailable = true;
		return factory;
	} catch {
		sharpAvailable = false;
		console.error("[browser-tool:info] sharp unavailable; screenshots pass through un-resized");
		return null;
	}
}

/** Smallest candidate wins; a tie keeps the earlier one. */
function pickSmallest(...candidates: EncodedImage[]): EncodedImage {
	return candidates.reduce((best, candidate) => (candidate.buffer.length < best.buffer.length ? candidate : best));
}

/**
 * Recompress one image to fit its byte budget.
 *
 * The first pass encodes the target size as PNG, JPEG, and (unless excluded)
 * WebP and keeps the smallest; a candidate whose encode throws is skipped. When
 * the winner still exceeds the budget, lower JPEG qualities are tried first and
 * a shrunk size afterwards; only strictly smaller results are accepted, and the
 * cheapest candidate is returned when nothing fits.
 * @param job - source bytes and ladder knobs.
 * @returns the smallest encoding produced, or null when Sharp cannot be loaded here.
 */
export async function encodeBest(job: EncodeJob): Promise<EncodedImage | null> {
	const sharp = await loadSharp();
	if (!sharp) return null;

	const encode = async (
		width: number,
		height: number,
		quality: number,
		format: ImageFormat,
	): Promise<EncodedImage | null> => {
		try {
			const pipeline = sharp(job.source, { failOn: "none" })
				.resize(width, height, { fit: "fill" })
				.removeAlpha();
			let output: Buffer;
			if (format === "png") output = await pipeline.png({ palette: true, quality }).toBuffer();
			else if (format === "jpeg") output = await pipeline.jpeg({ quality, mozjpeg: true }).toBuffer();
			else output = await pipeline.webp({ quality }).toBuffer();
			return { buffer: output, mimeType: `image/${format}` };
		} catch {
			return null;
		}
	};

	const formats: ImageFormat[] = job.excludeWebP ? ["png", "jpeg"] : ["png", "jpeg", "webp"];
	const candidates: EncodedImage[] = [];
	for (const format of formats) {
		const encoded = await encode(job.targetWidth, job.targetHeight, job.jpegQuality, format);
		if (encoded) candidates.push(encoded);
	}
	let best = pickSmallest(...(candidates.length > 0 ? candidates : [{ buffer: job.source, mimeType: job.sourceMime }]));

	// Quality ladder, then dimension ladder, while the result stays over budget.
	if (best.buffer.length > job.maxBytes) {
		for (const quality of [job.jpegQuality - 10, job.jpegQuality - 20, job.jpegQuality - 30]) {
			if (quality <= 10) break;
			const encoded = await encode(job.targetWidth, job.targetHeight, Math.max(10, quality), "jpeg");
			if (encoded && encoded.buffer.length < best.buffer.length) best = encoded;
		}
	}
	if (best.buffer.length > job.maxBytes && job.targetWidth > 480) {
		const scale = Math.max(0.5, Math.sqrt(job.maxBytes / best.buffer.length));
		const width = Math.max(480, Math.round(job.targetWidth * scale));
		const height = Math.max(320, Math.round(job.targetHeight * scale));
		for (const quality of [job.jpegQuality, job.jpegQuality - 20]) {
			const encoded = await encode(width, height, quality, "jpeg");
			if (encoded && encoded.buffer.length < best.buffer.length) best = encoded;
		}
	}

	return best;
}
