/**
 * Regression check for the Electron-Linux Sharp hand-off.
 *
 * Encodes one generated PNG through the built `lib/` and reports which process
 * did the work. Run it twice:
 *
 *   node scripts/image-worker-check.mjs                                  # in-process path
 *   ELECTRON_RUN_AS_NODE=1 DSH_PRIMARY_RUNTIME=<...> <electron> scripts/image-worker-check.mjs
 *
 * The second run aborts with SIGABRT (exit 134) on the pre-fix code, because
 * Electron's leaked GLib interposes the one Sharp's libvips links statically.
 * It must exit 0 here, with the encode done by a plain-Node child.
 */
import { readFile, readdir } from "node:fs/promises";
import { deflateSync } from "node:zlib";

const CRC_TABLE = (() => {
	const table = new Int32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c;
	}
	return table;
})();

function crc32(buffer) {
	let c = 0xffffffff;
	for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, "ascii");
	data.copy(out, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
	return out;
}

/** Deterministic noisy PNG so the encode path is always taken. */
function makePng(width, height) {
	const stride = width * 3 + 1;
	const raw = Buffer.alloc(stride * height);
	let seed = 0x12345678;
	for (let y = 0; y < height; y++) {
		raw[y * stride] = 0;
		for (let x = 0; x < width; x++) {
			seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
			const offset = y * stride + 1 + x * 3;
			raw[offset] = (((x * 255) / width) | 0) | (seed & 0x1f);
			raw[offset + 1] = (((y * 255) / height) | 0) | ((seed >>> 8) & 0x1f);
			raw[offset + 2] = seed & 0xff;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw, { level: 1 })),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

/** Dimensions straight out of the produced bytes, independent of the library. */
function outputDimensions(bytes) {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (buffer.length > 24 && buffer[0] === 0x89 && buffer[1] === 0x50) {
		return { mimeType: "image/png", width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
	}
	if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
		let offset = 2;
		while (offset + 9 < buffer.length) {
			if (buffer[offset] !== 0xff) {
				offset++;
				continue;
			}
			const marker = buffer[offset + 1];
			const size = buffer.readUInt16BE(offset + 2);
			const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
			if (sof) return { mimeType: "image/jpeg", width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
			offset += 2 + size;
		}
		return { mimeType: "image/jpeg", width: 0, height: 0 };
	}
	return { mimeType: "unknown", width: 0, height: 0 };
}

/** Live processes whose command line names the worker entry. */
async function workerProcesses(marker) {
	const found = [];
	if (process.platform !== "linux") return found;
	for (const entry of await readdir("/proc")) {
		if (!/^[0-9]+$/.test(entry)) continue;
		let cmdline;
		try {
			cmdline = await readFile("/proc/" + entry + "/cmdline", "utf8");
		} catch {
			continue;
		}
		if (cmdline.includes(marker)) found.push(Number(entry));
	}
	return found;
}

const failures = [];
function check(label, ok, detail) {
	console.log((ok ? "[ok] " : "[FAIL] ") + label + (detail === undefined ? "" : " — " + detail));
	if (!ok) failures.push(label);
}

const { resizeImage, _sharpAvailableForTest } = await import("../lib/browsers/image.js");
const { _rasterStateForTest, workerEntryPath } = await import("../lib/browsers/image-raster.js");

/** Native libraries this process has mapped, straight from the kernel. */
async function mappedLibraries() {
	if (process.platform !== "linux") return "";
	try {
		return await readFile("/proc/self/maps", "utf8");
	} catch {
		return "";
	}
}

const SOURCE_WIDTH = 1600;
const SOURCE_HEIGHT = 1000;
const png = makePng(SOURCE_WIDTH, SOURCE_HEIGHT);
const resized = await resizeImage(
	{ data: png.toString("base64"), mimeType: "image/png" },
	{ maxWidth: 400, maxHeight: 300, maxBytes: 64 * 1024, excludeWebP: true },
);
const facts = outputDimensions(resized.buffer);
const state = _rasterStateForTest();
const entry = workerEntryPath();
const children = await workerProcesses(entry);

check("encode path taken (wasResized)", resized.wasResized === true, String(resized.wasResized));
check("output smaller than source", resized.buffer.length < png.length, png.length + " -> " + resized.buffer.length);
check("output within target box", facts.width > 0 && facts.width <= 400 && facts.height > 0 && facts.height <= 300, facts.width + "x" + facts.height);
check("report matches produced bytes", resized.width === facts.width && resized.height === facts.height, resized.width + "x" + resized.height + " vs " + facts.width + "x" + facts.height);
check("mimeType matches produced bytes", resized.mimeType === facts.mimeType, resized.mimeType + " / " + facts.mimeType);
check("base64 getter matches buffer", Buffer.from(resized.data, "base64").equals(Buffer.from(resized.buffer)), resized.data.length + " base64 chars");
check("no webp when excluded", resized.mimeType !== "image/webp", resized.mimeType);

if (state.mode === "worker") {
	check("plain-node worker installed", typeof state.node === "string" && state.node.length > 0, String(state.node));
	check("worker process is alive", children.length > 0, "pids " + JSON.stringify(children));
} else {
	check("in-process mode used no worker", children.length === 0, "pids " + JSON.stringify(children));
}

// The host that must not load Sharp also must not map libvips: this is the
// direct proof that the crash source left the process, not just that it worked.
const maps = await mappedLibraries();
if (maps !== "") {
	const mapped = /libvips|sharp-linux/.test(maps);
	if (state.mode === "worker") {
		check("this process never mapped libvips", !mapped, mapped ? "libvips mapped" : "absent");
		check("host never attempted the in-process sharp load", _sharpAvailableForTest() === undefined, String(_sharpAvailableForTest()));
	} else {
		check("in-process path did map libvips", mapped, mapped ? "present" : "absent");
	}
}

console.log(JSON.stringify({
	electron: process.versions.electron ?? null,
	node: process.versions.node,
	platform: process.platform,
	mode: state.mode,
	workerNode: state.node ?? null,
	refused: state.refused ?? null,
	workerPids: children,
	inputBytes: png.length,
	outputBytes: resized.buffer.length,
	outputMime: resized.mimeType,
	outputDimensions: facts.width + "x" + facts.height,
	sourceDimensions: SOURCE_WIDTH + "x" + SOURCE_HEIGHT,
}));

if (failures.length > 0) {
	console.error("[image-worker-check] FAILED: " + failures.join(", "));
	process.exitCode = 1;
} else {
	console.log("[image-worker-check] OK");
}
