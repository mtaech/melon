/**
 * Unit tests for the Sharp dispatch seam: which runtime needs a worker, which
 * plain Node executable runs it, which entry path a packaged host can open, and
 * that the in-process ladder really encodes.
 *
 * The real-encode cases build their own PNG fixture with node:zlib, so nothing
 * here depends on Sharp to make its input. Bun 1.4.3 runs the package's Sharp
 * 0.33.5 in-process; if a host cannot load Sharp at all, those cases say so and
 * fall back to scripts/image-worker-check.mjs (plain Node) for coverage instead
 * of hanging the suite.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { encodeBest, sharpLoadState } from "../src/browsers/image-encode.js";
import type { EncodeJob } from "../src/browsers/image-encode.js";
import {
	_rasterStateForTest,
	encodeWithSharp,
	rasterWorkerRequired,
	resolveWorkerNode,
	unpackedSibling,
	workerEntryPath,
} from "../src/browsers/image-raster.js";

/* ------------------------------------------------------------------ fixture */

/** CRC-32 as PNG requires it. */
function crc32(bytes: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** One length-prefixed, CRC-checked PNG chunk. */
function pngChunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.byteLength, 0);
	const typeBytes = Buffer.from(type, "ascii");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
	return Buffer.concat([length, typeBytes, data, crc]);
}

/** Truecolor PNG of random noise: large, and hostile to compression. */
function noisyPng(width: number, height: number): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 2;
	const raw = Buffer.alloc(height * (1 + width * 3));
	const pixels = randomBytes(width * height * 3);
	for (let y = 0; y < height; y += 1) {
		const row = y * (1 + width * 3);
		raw[row] = 0;
		pixels.copy(raw, row + 1, y * width * 3, (y + 1) * width * 3);
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", header),
		pngChunk("IDAT", deflateSync(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

const SOURCE_PNG = noisyPng(320, 240);

/** The ladder job every real-encode case starts from. */
function job(overrides: Partial<EncodeJob> = {}): EncodeJob {
	return {
		source: SOURCE_PNG,
		sourceMime: "image/png",
		targetWidth: 160,
		targetHeight: 120,
		maxBytes: SOURCE_PNG.byteLength,
		jpegQuality: 82,
		excludeWebP: false,
		...overrides,
	};
}

/** Report once when the host cannot run Sharp, instead of hanging the suite. */
let announcedFallback = false;
function noSharp(): null {
	if (!announcedFallback) {
		announcedFallback = true;
		console.error("[browser-tool:test] Sharp cannot run in this bun process; real-encode coverage is scripts/image-worker-check.mjs");
	}
	return null;
}

/* ---------------------------------------------------------------- routing */

describe("rasterWorkerRequired", () => {
	test("Electron on Linux must run Sharp outside this process", () => {
		expect(rasterWorkerRequired({ electron: "44.7.0" }, "linux")).toBe(true);
	});

	test("plain Node keeps the in-process path", () => {
		expect(rasterWorkerRequired({ node: "24.21.0" }, "linux")).toBe(false);
		expect(rasterWorkerRequired({}, "linux")).toBe(false);
	});

	test("Electron off Linux keeps the in-process path", () => {
		expect(rasterWorkerRequired({ electron: "44.7.0" }, "darwin")).toBe(false);
		expect(rasterWorkerRequired({ electron: "44.7.0" }, "win32")).toBe(false);
	});

	test("this process decides the same way the injected facts do", () => {
		expect(rasterWorkerRequired()).toBe(process.platform === "linux" && process.versions.electron !== undefined);
	});
});

describe("resolveWorkerNode", () => {
	const NODE_REL = join("dependencies", "node", "bin", process.platform === "win32" ? "node.exe" : "node");

	test("DSH_BROWSER_NODE is tried first and wins", () => {
		const probes: string[] = [];
		const found = resolveWorkerNode(
			{ DSH_BROWSER_NODE: "/opt/explicit/node", DSH_PRIMARY_RUNTIME: "/opt/primary", DSH_BUNDLED_PRIMARY_RUNTIME: "/opt/bundled" },
			(path) => { probes.push(path); return true; },
		);
		expect(found).toBe("/opt/explicit/node");
		expect(probes[0]).toBe("/opt/explicit/node");
	});

	test("a missing explicit node falls through to the primary runtime", () => {
		const primary = "/opt/primary";
		const found = resolveWorkerNode(
			{ DSH_BROWSER_NODE: "/opt/gone/node", DSH_PRIMARY_RUNTIME: primary },
			(path) => path === join(primary, NODE_REL),
		);
		expect(found).toBe(join(primary, NODE_REL));
	});

	test("a missing explicit node falls back to the runtime candidate, and to nothing when both are gone", () => {
		const primary = "/opt/primary";
		const probes: string[] = [];
		// Explicit path and runtime node both missing: this host has no worker node.
		expect(resolveWorkerNode(
			{ DSH_BROWSER_NODE: "/opt/gone/node", DSH_PRIMARY_RUNTIME: primary },
			(path) => { probes.push(path); return false; },
		)).toBeUndefined();
		expect(probes).toEqual(["/opt/gone/node", join(primary, NODE_REL)]);
	});

	test("the bundled runtime is tried last, after the primary one", () => {
		const primary = "/opt/primary";
		const bundled = "/opt/bundled";
		const probes: string[] = [];
		const found = resolveWorkerNode(
			{ DSH_PRIMARY_RUNTIME: primary, DSH_BUNDLED_PRIMARY_RUNTIME: bundled },
			(path) => { probes.push(path); return path === join(bundled, NODE_REL); },
		);
		expect(found).toBe(join(bundled, NODE_REL));
		expect(probes).toEqual([join(primary, NODE_REL), join(bundled, NODE_REL)]);
	});

	test("no configured candidate leaves the host without a worker node", () => {
		expect(resolveWorkerNode({}, () => true)).toBeUndefined();
		expect(resolveWorkerNode({ DSH_BROWSER_NODE: "   ", DSH_PRIMARY_RUNTIME: "" }, () => true)).toBeUndefined();
	});

	test("a candidate that does not exist is not returned", () => {
		expect(resolveWorkerNode({ DSH_BROWSER_NODE: "/definitely/not/here/node" }, () => false)).toBeUndefined();
	});

	test("the injected probe is the only existence check", () => {
		const probes: string[] = [];
		resolveWorkerNode({ DSH_BROWSER_NODE: "/probe/me" }, (path) => { probes.push(path); return false; });
		expect(probes).toEqual(["/probe/me"]);
	});
});

describe("workerEntryPath", () => {
	const MODULE_URL = "file:///opt/app/lib/browsers/image-raster.js";

	test("a plain installation uses the entry beside the module", () => {
		const expected = "/opt/app/lib/browsers/image-worker-entry.js";
		const probes: string[] = [];
		const entry = workerEntryPath(MODULE_URL, (path) => { probes.push(path); return path === expected; });
		expect(entry).toBe(expected);
		expect(probes).toEqual([expected]);
	});

	test("a packaged host gets the unpacked sibling, never the archived path", () => {
		const archivedModule = "file:///opt/app/resources/app.asar/lib/browsers/image-raster.js";
		const expected = "/opt/app/resources/app.asar.unpacked/lib/browsers/image-worker-entry.js";
		const probes: string[] = [];
		const entry = workerEntryPath(archivedModule, (path) => { probes.push(path); return path === expected; });
		expect(entry).toBe(expected);
		expect(probes).toEqual([expected]);
	});

	test("a packaged host without the unpacked entry is told what is missing", () => {
		expect(() => workerEntryPath("file:///opt/app/resources/app.asar/lib/browsers/image-raster.js", () => false))
			.toThrow(/app\.asar\.unpacked/);
	});

	test("a missing built entry is reported with its path", () => {
		expect(() => workerEntryPath(MODULE_URL, () => false)).toThrow(/image-worker-entry\.js/);
	});

	test("unpackedSibling maps archived paths only", () => {
		expect(unpackedSibling("/opt/app/resources/app.asar/lib/x.js")).toBe("/opt/app/resources/app.asar.unpacked/lib/x.js");
		expect(unpackedSibling("/opt/app/resources/app.asar.unpacked/lib/x.js")).toBeUndefined();
		expect(unpackedSibling("/opt/app/lib/x.js")).toBeUndefined();
		expect(unpackedSibling("/opt/app/resources/app.asar")).toBeUndefined();
	});
});

/* ------------------------------------------------------------ real encode */

describe("in-process encodeBest", () => {
	test("Sharp has not been attempted before the first encode", () => {
		expect(sharpLoadState()).toBeUndefined();
	});

	test("this host keeps the in-process path", () => {
		expect(_rasterStateForTest()).toEqual({ mode: "in-process" });
	});

	test("the fixture is a valid PNG of the expected size", () => {
		expect(SOURCE_PNG.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
		expect(SOURCE_PNG.readUInt32BE(16)).toBe(320);
		expect(SOURCE_PNG.readUInt32BE(20)).toBe(240);
		expect(SOURCE_PNG.byteLength).toBeGreaterThan(128 * 1024);
	});

	test("encodeBest shrinks the image to the target size", async () => {
		const result = await encodeBest(job());
		if (result === null) {
			noSharp();
			return;
		}
		expect(["image/png", "image/jpeg", "image/webp"]).toContain(result.mimeType);
		expect(result.buffer.byteLength).toBeLessThan(SOURCE_PNG.byteLength);
		expect(Buffer.isBuffer(result.buffer)).toBe(true);
		expect(sharpLoadState()).toBe(true);

		const sharp = (await import("sharp")).default;
		const metadata = await sharp(Buffer.from(result.buffer)).metadata();
		expect(metadata.width).toBe(160);
		expect(metadata.height).toBe(120);
		expect(metadata.format).toBe(result.mimeType.slice("image/".length));
	});

	test("an undecodable source passes through unchanged", async () => {
		const garbage = Buffer.from("this is definitely not an image");
		const result = await encodeBest(job({ source: garbage, sourceMime: "image/png", maxBytes: garbage.byteLength }));
		if (result === null) {
			noSharp();
			return;
		}
		expect(result.mimeType).toBe("image/png");
		expect(Buffer.from(result.buffer).equals(garbage)).toBe(true);
	});

	test("excludeWebP never produces a WebP candidate", async () => {
		const result = await encodeBest(job({ excludeWebP: true }));
		if (result === null) {
			noSharp();
			return;
		}
		expect(["image/png", "image/jpeg"]).toContain(result.mimeType);
		expect(result.mimeType).not.toBe("image/webp");
	});

	// Compressing noise through every ladder rung is the one slow case here, so it
	// gets its own budget instead of competing with the 5s default.
	test("a tight budget walks the quality and dimension ladders", async () => {
		// targetWidth above 480 is what makes the dimension ladder reachable.
		const wide = { targetWidth: 520, targetHeight: 400 };
		const generous = await encodeBest(job({ ...wide, maxBytes: SOURCE_PNG.byteLength }));
		if (generous === null) {
			noSharp();
			return;
		}
		const tight = await encodeBest(job({ ...wide, maxBytes: 4096 }));
		expect(tight).not.toBeNull();
		expect(tight === null ? 0 : tight.buffer.byteLength).toBeLessThan(generous.buffer.byteLength);
	}, 30_000);

	test("encodeWithSharp routes the same job through the in-process ladder", async () => {
		const direct = await encodeBest(job());
		if (direct === null) {
			noSharp();
			return;
		}
		const routed = await encodeWithSharp(job());
		expect(routed).not.toBeNull();
		expect(routed === null ? 0 : Buffer.from(routed.buffer).equals(Buffer.from(direct.buffer))).toBe(true);
		expect(_rasterStateForTest().mode).toBe("in-process");
	});
});
