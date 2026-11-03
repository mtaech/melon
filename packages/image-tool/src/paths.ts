/**
 * Output-path helpers: resolve a caller-supplied destination against the
 * session cwd, derive file names, and build the per-image suffix for `n > 1`.
 */
import { randomBytes } from "node:crypto";
import * as path from "node:path";

/** Resolve a possibly-relative path against a base cwd (falling back to the process cwd). */
export function resolveToCwd(p: string, cwd: string | undefined): string {
	if (path.isAbsolute(p)) return p;
	return path.resolve(cwd ?? process.cwd(), p);
}

/** Extension (with dot) for one supported output format. */
export function extensionFor(format: "png" | "jpeg" | "webp"): string {
	switch (format) {
		case "png": return ".png";
		case "jpeg": return ".jpg";
		case "webp": return ".webp";
	}
}

/** A short, sortable, collision-resistant stem for a generated file. */
export function generatedStem(): string {
	const now = new Date();
	const pad = (n: number, width = 2) => String(n).padStart(width, "0");
	const stamp = [
		now.getFullYear(),
		pad(now.getMonth() + 1),
		pad(now.getDate()),
	].join("") + "-" + [pad(now.getHours()), pad(now.getMinutes()), pad(now.getSeconds())].join("");
	return `image-${stamp}-${randomBytes(3).toString("hex")}`;
}

/**
 * Expand the destination to one concrete file per image.
 * @param dest - caller-supplied file or directory path (may be relative), or undefined.
 * @param cwd - session working directory.
 * @param count - number of images the request will produce.
 * @param extension - file extension including the dot.
 * @param defaultDir - configured output directory; empty means `cwd`.
 * @param isDirectory - probe used to decide whether `dest` names an existing directory.
 * @returns absolute paths, one per image.
 */
export function planDestinations(options: {
	dest: string | undefined;
	cwd: string | undefined;
	count: number;
	extension: string;
	defaultDir: string;
	isDirectory: (absolutePath: string) => boolean;
}): string[] {
	const { dest, cwd, count, extension, defaultDir, isDirectory } = options;
	const base = cwd ?? process.cwd();
	if (dest === undefined || dest.trim() === "") {
		const dir = defaultDir ? resolveToCwd(defaultDir, base) : base;
		const stem = generatedStem();
		return Array.from({ length: count }, (_unused, index) =>
			path.join(dir, stemFor(stem, index, count) + extension));
	}
	const absolute = resolveToCwd(dest.trim(), base);
	const asDirectory = /[\\/]$/.test(dest.trim()) || isDirectory(absolute);
	if (asDirectory) {
		const stem = generatedStem();
		return Array.from({ length: count }, (_unused, index) =>
			path.join(absolute, stemFor(stem, index, count) + extension));
	}
	if (count === 1) return [path.extname(absolute) ? absolute : `${absolute}${extension}`];
	const ext = path.extname(absolute) || extension;
	const stem = path.basename(absolute, path.extname(absolute));
	const dir = path.dirname(absolute);
	return Array.from({ length: count }, (_unused, index) =>
		path.join(dir, `${stem}-${index + 1}${ext}`));
}

function stemFor(stem: string, index: number, count: number): string {
	return count === 1 ? stem : `${stem}-${index + 1}`;
}
