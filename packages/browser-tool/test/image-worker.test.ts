/**
 * Unit tests for the image worker channel: the frame protocol shared by host and
 * worker, and the host-side client that drives it.
 *
 * Every client test injects a fake launcher, so no test here starts a process:
 * the fake child is an EventEmitter whose stdio are real duplex streams, which
 * keeps backpressure, 'data', 'drain', and 'end' behaviour realistic.
 */
import { describe, expect, jest, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { PassThrough } from "node:stream";
import type { EncodedImage, EncodeJob } from "../src/browsers/image-encode.js";
import { ImageWorker } from "../src/browsers/image-worker-client.js";
import { FrameDecoder, MAX_FRAME_BYTES, encodeFrame } from "../src/browsers/image-worker-protocol.js";

const NODE = "/opt/plain-node/bin/node";
const SCRIPT = "/opt/browser-tool/image-worker-entry.js";

/* ------------------------------------------------------------------ protocol */

/** One decoded frame, ready for assertions. */
interface DecodedFrame {
	header: Record<string, unknown>;
	body: Buffer;
}

/** Feed chunks through a fresh decoder and collect frames; the first error wins. */
function decodeFrames(chunks: readonly Buffer[]): DecodedFrame[] {
	const frames: DecodedFrame[] = [];
	const errors: Error[] = [];
	const decoder = new FrameDecoder(
		(headerText, body) => {
			expect(typeof headerText).toBe("string");
			expect(Buffer.isBuffer(body)).toBe(true);
			frames.push({ header: JSON.parse(headerText) as Record<string, unknown>, body });
		},
		(error) => {
			errors.push(error);
		},
	);
	for (const chunk of chunks) decoder.push(chunk);
	if (errors.length > 0) throw errors[0];
	return frames;
}

/** Build any payload from its two sections, without going through encodeFrame. */
function rawPayload(headerJson: string, body: Buffer = Buffer.alloc(0)): Buffer {
	const header = Buffer.from(headerJson, "utf8");
	const payload = Buffer.alloc(4 + header.byteLength + body.byteLength);
	payload.writeUInt32BE(header.byteLength, 0);
	header.copy(payload, 4);
	body.copy(payload, 4 + header.byteLength);
	return payload;
}

/** Wrap any payload in the outer length prefix, even one encodeFrame would reject. */
function rawFrame(payload: Buffer): Buffer {
	const frame = Buffer.alloc(4 + payload.byteLength);
	frame.writeUInt32BE(payload.byteLength, 0);
	payload.copy(frame, 4);
	return frame;
}

/** Build a frame carrying a declared outer length that does not match its bytes. */
function frameWithDeclaredLength(declared: number, bytes: Buffer = Buffer.alloc(0)): Buffer {
	const frame = Buffer.alloc(4 + bytes.byteLength);
	frame.writeUInt32BE(declared, 0);
	bytes.copy(frame, 4);
	return frame;
}

/** Collect decoder outcomes for malformed input. */
function collect(): { frames: DecodedFrame[]; errors: Error[]; push: (chunk: Buffer) => void } {
	const frames: DecodedFrame[] = [];
	const errors: Error[] = [];
	const decoder = new FrameDecoder(
		(headerText, body) => {
			frames.push({ header: JSON.parse(headerText) as Record<string, unknown>, body });
		},
		(error) => {
			errors.push(error);
		},
	);
	return { frames, errors, push: (chunk) => { decoder.push(chunk); } };
}

describe("image worker frame protocol", () => {
	test("MAX_FRAME_BYTES is the documented 64 MiB", () => {
		expect(MAX_FRAME_BYTES).toBe(64 * 1024 * 1024);
	});

	test("a frame round-trips header JSON and raw body bytes", () => {
		const header = { id: 7, op: "encodeBest", job: { targetWidth: 800 } };
		const body = new Uint8Array([0, 1, 2, 250, 251, 252, 0]);
		const frame = encodeFrame(header, body);

		// Big-endian outer length, and the payload length covers the header length field.
		expect(frame.readUInt32BE(0)).toBe(frame.byteLength - 4);
		expect(frame.readUInt32BE(4)).toBe(Buffer.from(JSON.stringify(header), "utf8").byteLength);

		const frames = decodeFrames([frame]);
		expect(frames).toHaveLength(1);
		expect(frames[0].header).toEqual(header);
		expect(frames[0].body.equals(Buffer.from(body))).toBe(true);
	});

	test("a header with multi-byte UTF-8 counts bytes, not characters", () => {
		const header = { id: 3, message: "sharp unavailable \u2014 \u56fe\u7247\u7f16\u7801\u5931\u8d25 \ud83d\ude80" };
		const frame = encodeFrame(header, new Uint8Array([9]));
		expect(frame.readUInt32BE(4)).toBe(Buffer.from(JSON.stringify(header), "utf8").byteLength);

		const frames = decodeFrames([frame]);
		expect(frames[0].header).toEqual(header);
		expect(frames[0].body.equals(Buffer.from([9]))).toBe(true);
	});

	test("a missing body decodes as empty bytes", () => {
		const frames = decodeFrames([encodeFrame({ id: 1, ok: true })]);
		expect(frames).toHaveLength(1);
		expect(frames[0].header).toEqual({ id: 1, ok: true });
		expect(frames[0].body.byteLength).toBe(0);
	});

	test("an explicit empty body decodes as empty bytes", () => {
		const frames = decodeFrames([encodeFrame({ id: 2, ok: false }, new Uint8Array())]);
		expect(frames[0].body.byteLength).toBe(0);
	});

	test("a body that is a view into a larger buffer travels as just its bytes", () => {
		const backing = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
		const view = backing.subarray(2, 5);
		const frames = decodeFrames([encodeFrame({ id: 4 }, view)]);
		expect(frames[0].body.equals(Buffer.from([3, 4, 5]))).toBe(true);
	});

	test("every split point of one frame decodes to the same frame", () => {
		const header = { id: 11, op: "encodeBest", job: { jpegQuality: 82 } };
		const body = new Uint8Array([137, 80, 78, 71, 0, 255, 254, 1, 2, 3]);
		const frame = encodeFrame(header, body);
		for (let split = 0; split <= frame.byteLength; split += 1) {
			const decoded = decodeFrames([frame.subarray(0, split), frame.subarray(split)]);
			expect(decoded).toHaveLength(1);
			expect(decoded[0].header).toEqual(header);
			expect(decoded[0].body.equals(Buffer.from(body))).toBe(true);
		}
	});

	test("one byte per push decodes to one frame", () => {
		const header = { id: 12, ok: true, mimeType: "image/webp" };
		const body = new Uint8Array([1, 2, 3, 4, 5]);
		const frame = encodeFrame(header, body);
		const chunks: Buffer[] = [];
		for (const byte of frame) chunks.push(Buffer.from([byte]));
		const decoded = decodeFrames(chunks);
		expect(decoded).toHaveLength(1);
		expect(decoded[0].header).toEqual(header);
		expect(decoded[0].body.equals(Buffer.from(body))).toBe(true);
	});

	test("one push carrying several frames reports them in order", () => {
		const first = encodeFrame({ id: 1 }, new Uint8Array([1, 1]));
		const second = encodeFrame({ id: 2 }, new Uint8Array([2, 2, 2]));
		const third = encodeFrame({ id: 3 });
		const frames = decodeFrames([Buffer.concat([first, second, third])]);
		expect(frames.map((frame) => frame.header.id)).toEqual([1, 2, 3]);
		expect(frames[0].body.equals(Buffer.from([1, 1]))).toBe(true);
		expect(frames[1].body.equals(Buffer.from([2, 2, 2]))).toBe(true);
		expect(frames[2].body.byteLength).toBe(0);
	});

	test("a partially delivered trailing frame waits for its remaining bytes", () => {
		const first = encodeFrame({ id: 1 }, new Uint8Array([7]));
		const second = encodeFrame({ id: 2 }, new Uint8Array([8, 9]));
		const joined = Buffer.concat([first, second]);
		const cut = joined.byteLength - 3;
		const decoderFrames: DecodedFrame[] = [];
		const errors: Error[] = [];
		const decoder = new FrameDecoder(
			(headerText, body) => { decoderFrames.push({ header: JSON.parse(headerText) as Record<string, unknown>, body }); },
			(error) => { errors.push(error); },
		);
		decoder.push(joined.subarray(0, cut));
		expect(decoderFrames.map((frame) => frame.header.id)).toEqual([1]);
		expect(errors).toHaveLength(0);
		decoder.push(joined.subarray(cut));
		expect(decoderFrames.map((frame) => frame.header.id)).toEqual([1, 2]);
		expect(errors).toHaveLength(0);
	});

	test("an empty chunk is ignored", () => {
		const frames = decodeFrames([Buffer.alloc(0), encodeFrame({ id: 5 }), Buffer.alloc(0)]);
		expect(frames).toHaveLength(1);
		expect(frames[0].header.id).toBe(5);
	});

	test("a payload length above the limit fails the channel", () => {
		const collector = collect();
		collector.push(frameWithDeclaredLength(MAX_FRAME_BYTES + 1));
		expect(collector.errors).toHaveLength(1);
		expect(collector.errors[0]).toBeInstanceOf(Error);
		expect(collector.errors[0].message.length).toBeGreaterThan(0);
		expect(collector.frames).toHaveLength(0);
	});

	test("a payload length below the header length field fails the channel", () => {
		for (const declared of [0, 1, 3]) {
			const collector = collect();
			collector.push(Buffer.from([0, 0, 0, declared]));
			expect(collector.errors).toHaveLength(1);
			expect(collector.frames).toHaveLength(0);
		}
	});

	test("a header length beyond the payload fails the channel", () => {
		// The remaining bytes are valid JSON on their own, so only the declared
		// header length can reject this frame; without that check it would be
		// delivered as a (silently truncated) header instead of failing.
		const payload = rawPayload('{"id":1}');
		payload.writeUInt32BE(20, 0);
		const collector = collect();
		collector.push(rawFrame(payload));
		expect(collector.errors).toHaveLength(1);
		expect(collector.frames).toHaveLength(0);
	});

	test("a header that is not JSON fails the channel", () => {
		const collector = collect();
		collector.push(rawFrame(rawPayload("{not json")));
		expect(collector.errors).toHaveLength(1);
		expect(collector.errors[0]).toBeInstanceOf(Error);
		expect(collector.frames).toHaveLength(0);
	});

	test("a failed decoder reports once and never consumes later bytes", () => {
		const collector = collect();
		const valid = encodeFrame({ id: 99 }, new Uint8Array([1, 2, 3]));
		collector.push(rawFrame(rawPayload("{oops")));
		collector.push(rawFrame(rawPayload("{oops again")));
		collector.push(valid);
		collector.push(frameWithDeclaredLength(MAX_FRAME_BYTES + 1));
		expect(collector.errors).toHaveLength(1);
		expect(collector.frames).toHaveLength(0);
	});

	test("a failing frame in a multi-frame push stops the push and keeps earlier frames", () => {
		const collector = collect();
		const good = encodeFrame({ id: 21 }, new Uint8Array([4, 5]));
		const bad = rawFrame(rawPayload("{nope"));
		const later = encodeFrame({ id: 22 }, new Uint8Array([6]));
		collector.push(Buffer.concat([good, bad, later]));
		expect(collector.frames.map((frame) => frame.header.id)).toEqual([21]);
		expect(collector.errors).toHaveLength(1);
	});
});

/* -------------------------------------------------------------------- client */

/** stdio stream that tracks the ref state the client toggles. */
class FakeStream extends PassThrough {
	referenced = true;

	ref(): this {
		this.referenced = true;
		return this;
	}

	unref(): this {
		this.referenced = false;
		return this;
	}
}

/** Worker stdin: records written frames and can report backpressure. */
class FakeStdin extends FakeStream {
	readonly frames: Buffer[] = [];
	private blockedWrites = 0;

	blockWrites(count: number): void {
		this.blockedWrites = count;
	}

	override write(chunk: unknown, encoding?: unknown, callback?: unknown): boolean {
		this.frames.push(Buffer.from(chunk as Uint8Array));
		const blocked = this.blockedWrites > 0;
		if (blocked) this.blockedWrites -= 1;
		const done = typeof encoding === "function" ? encoding : callback;
		if (typeof done === "function") (done as (error?: Error | null) => void)(null);
		return !blocked;
	}

	fireDrain(): void {
		this.emit("drain");
	}
}

/** One fake worker process: real streams, evented lifecycle, recorded signals. */
class FakeChild extends EventEmitter {
	readonly stdin = new FakeStdin();
	readonly stdout = new FakeStream();
	readonly stderr = new FakeStream();
	readonly kills: string[] = [];
	referenced = true;
	autoExitOnKill = true;
	pid = 4242;
	/** Exit facts a live worker reports as null; the client reads them before reuse. */
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;

	kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
		this.kills.push(signal);
		if (this.autoExitOnKill) queueMicrotask(() => { this.emit("exit", null, signal); });
		return true;
	}

	ref(): this {
		this.referenced = true;
		return this;
	}

	unref(): this {
		this.referenced = false;
		return this;
	}

	/** Write one reply frame as the worker would. */
	reply(header: object, body: Uint8Array = new Uint8Array()): void {
		this.stdout.write(encodeFrame(header, body));
	}
}

/**
 * Fake worker handle that never carried exit facts at all.
 *
 * Caller-injected handles may simply omit `exitCode`/`signalCode`; the client's
 * reuse check must read that absence as "not dead", never as "dead".
 */
class BareChild extends EventEmitter {
	readonly stdin = new FakeStdin();
	readonly stdout = new FakeStream();
	readonly stderr = new FakeStream();
	pid = 4343;

	kill(_signal?: NodeJS.Signals): boolean {
		return true;
	}

	ref(): this {
		return this;
	}

	unref(): this {
		return this;
	}

	/** Write one reply frame as the worker would. */
	reply(header: object, body: Uint8Array = new Uint8Array()): void {
		this.stdout.write(encodeFrame(header, body));
	}
}

/**
 * Fake worker whose handle has no stdio pipes at all.
 *
 * A missing pipe is not evidence of death; the reuse check must not treat it as
 * one, or every request would spawn a fresh process.
 */
class PipeChildless extends EventEmitter {
	readonly stdin = null;
	readonly stdout = null;
	readonly stderr = null;
	pid = 4444;

	kill(): boolean {
		return true;
	}

	ref(): this {
		return this;
	}

	unref(): this {
		return this;
	}
}

/** Spawn facts one fake run recorded. */
interface SpawnCall {
	command: string;
	args: readonly string[];
	options: SpawnOptions;
}

const SOURCE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3]);
const JOB: EncodeJob = {
	source: SOURCE,
	sourceMime: "image/png",
	targetWidth: 800,
	targetHeight: 600,
	maxBytes: 1024 * 1024,
	jpegQuality: 82,
	excludeWebP: false,
};

const DEFAULT_ENVIRONMENT: NodeJS.ProcessEnv = { PATH: "/usr/bin", HOME: "/home/tester" };

/** Build a worker over fake children, recording every spawn. */
function makeWorker(options: {
	autoExitOnKill?: boolean;
	environment?: NodeJS.ProcessEnv;
	onStderr?: (chunk: string) => void;
} = {}): { worker: ImageWorker; children: FakeChild[]; calls: SpawnCall[]; stderr: string[] } {
	const children: FakeChild[] = [];
	const calls: SpawnCall[] = [];
	const stderr: string[] = [];
	const worker = new ImageWorker({
		node: NODE,
		script: SCRIPT,
		environment: options.environment ?? DEFAULT_ENVIRONMENT,
		onStderr: options.onStderr ?? ((chunk: string) => { stderr.push(chunk); }),
		launch: (command: string, args: readonly string[], spawnOptions: SpawnOptions): ChildProcess => {
			calls.push({ command, args, options: spawnOptions });
			const child = new FakeChild();
			child.autoExitOnKill = options.autoExitOnKill ?? true;
			children.push(child);
			return child as unknown as ChildProcess;
		},
	});
	return { worker, children, calls, stderr };
}

/** Let pending microtasks and stream events run; never a sleep. */
function turn(count = 1): Promise<void> {
	let chain = Promise.resolve();
	for (let index = 0; index < count; index += 1) {
		chain = chain.then(() => new Promise<void>((resolve) => { setImmediate(resolve); }));
	}
	return chain;
}

/** Wait for a predicate using event-loop turns, failing loudly instead of hanging. */
async function until(predicate: () => boolean, label: string): Promise<void> {
	for (let index = 0; index < 200; index += 1) {
		if (predicate()) return;
		await turn();
	}
	throw new Error("timed out waiting for " + label);
}

/** How one request settled. */
type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Capture a request's settlement the moment it is created.
 *
 * Bun 1.4.3 blocks the thread when `expect(promise).rejects` runs while the
 * promise is still pending, so every rejection assertion goes through this
 * helper, which also keeps a rejection from escaping as unhandled.
 */
function settle<T>(promise: Promise<T>): Promise<Outcome<T>> {
	return promise.then(
		(value: T): Outcome<T> => ({ ok: true, value }),
		(error: unknown): Outcome<T> => ({ ok: false, error }),
	);
}

/** Await a captured outcome and require it to be a rejection. */
async function rejectionOf<T>(outcome: Promise<Outcome<T>>): Promise<Error> {
	const settled = await outcome;
	if (settled.ok) throw new Error("expected the request to reject, but it resolved");
	expect(settled.error).toBeInstanceOf(Error);
	return settled.error as Error;
}

/** The fake worker surface the client reaches through its ChildProcess handle. */
interface FakeWorkerHandle {
	readonly stdin: FakeStdin;
	readonly stdout: FakeStream;
	readonly stderr: FakeStream;
	reply(header: object, body?: Uint8Array): void;
}

/** Frames the client has written to one fake worker. */
function writtenFrames(child: FakeWorkerHandle): DecodedFrame[] {
	return decodeFrames(child.stdin.frames);
}

/** Id of the request the client wrote at one position. */
function writtenId(child: FakeWorkerHandle, index = 0): number {
	const id = writtenFrames(child)[index].header.id;
	expect(typeof id).toBe("number");
	return id as number;
}

/** Answer one written request frame like a healthy worker would. */
function answerRequest(child: FakeWorkerHandle, index: number, mimeType: string, bytes: number[]): void {
	child.reply({ id: writtenId(child, index), ok: true, mimeType }, new Uint8Array(bytes));
}

/** Require one captured request outcome to be a success and return its image. */
async function imageOf(outcome: Promise<Outcome<EncodedImage>>): Promise<EncodedImage> {
	const settled = await outcome;
	if (!settled.ok) throw new Error("expected the request to succeed, but it rejected: " + String((settled.error as Error).message));
	return settled.value;
}

describe("ImageWorker client", () => {
	test("nothing spawns until the first request, then one child serves it", async () => {
		const { worker, children, calls } = makeWorker();
		expect(children).toHaveLength(0);

		const pending = worker.encodeBest(JOB);
		await until(() => children.length === 1, "the first spawn");
		expect(calls).toHaveLength(1);
		expect(calls[0].command).toBe(NODE);
		expect(calls[0].args).toEqual([SCRIPT]);
		expect(calls[0].options.stdio).toEqual(["pipe", "pipe", "pipe"]);

		const child = children[0];
		await until(() => child.stdin.frames.length === 1, "the request frame");
		child.reply({ id: writtenId(child), ok: true, mimeType: "image/png" }, new Uint8Array([1]));
		await pending;
		expect(children).toHaveLength(1);
	});

	test("the request frame carries the job facts in the header and the source in the body", async () => {
		const { worker, children } = makeWorker();
		const pending = worker.encodeBest(JOB);
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");
		const frame = writtenFrames(children[0])[0];

		expect(frame.header.op).toBe("encodeBest");
		expect(frame.header.job).toEqual({
			sourceMime: "image/png",
			targetWidth: 800,
			targetHeight: 600,
			maxBytes: 1024 * 1024,
			jpegQuality: 82,
			excludeWebP: false,
		});
		expect(Object.keys(frame.header.job as object)).not.toContain("source");
		expect(frame.body.equals(Buffer.from(SOURCE))).toBe(true);
		// The header must stay small: image bytes never travel base64-encoded.
		expect(JSON.stringify(frame.header).length).toBeLessThan(512);

		children[0].reply({ id: writtenId(children[0]), ok: true, mimeType: "image/jpeg" }, new Uint8Array([9]));
		await pending;
	});

	test("a successful reply resolves with the replied bytes and media type", async () => {
		const { worker, children } = makeWorker();
		const pending = worker.encodeBest(JOB);
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");
		const encoded = new Uint8Array([10, 20, 30, 40, 50]);
		children[0].reply({ id: writtenId(children[0]), ok: true, mimeType: "image/webp" }, encoded);

		const result = await pending;
		expect(result.mimeType).toBe("image/webp");
		expect(result.buffer.equals(Buffer.from(encoded))).toBe(true);
	});

	test("the client returns the same runtime buffer shape as the in-process path", async () => {
		// Contract between the two paths: the in-process ladder hands back Sharp's
		// Buffer, so the worker path must not degrade it to a bare Uint8Array.
		const { worker, children } = makeWorker();
		const pending = worker.encodeBest(JOB);
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");
		children[0].reply({ id: writtenId(children[0]), ok: true, mimeType: "image/png" }, new Uint8Array([0x89, 0x50, 0x01, 0x02]));

		const result = await pending;
		expect(result.buffer).toBeInstanceOf(Buffer);
		expect(Buffer.isBuffer(result.buffer)).toBe(true);
		expect(typeof (result.buffer as { readUInt16BE?: unknown }).readUInt16BE).toBe("function");
		expect((result.buffer as Buffer).readUInt16BE(0)).toBe(0x8950);
	});

	test("a failed reply rejects with the worker's message", async () => {
		const { worker, children } = makeWorker();
		const pending = settle(worker.encodeBest(JOB));
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");
		children[0].reply({ id: writtenId(children[0]), ok: false, message: "sharp unavailable in the image worker" });

		expect((await rejectionOf(pending)).message).toBe("sharp unavailable in the image worker");
	});

	test("a success reply without a media type is refused", async () => {
		const { worker, children } = makeWorker();
		const pending = settle(worker.encodeBest(JOB));
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");
		children[0].reply({ id: writtenId(children[0]), ok: true });

		await rejectionOf(pending);
	});

	test("concurrent requests are paired by id even when replies arrive out of order", async () => {
		const { worker, children } = makeWorker();
		const first = worker.encodeBest(JOB);
		const second = worker.encodeBest({ ...JOB, source: new Uint8Array([1, 1, 1, 1, 1, 1, 1, 1]), targetWidth: 320 });
		await until(() => children[0]?.stdin.frames.length === 2, "both request frames");

		const child = children[0];
		const frames = writtenFrames(child).map((frame) => frame.header.id as number);
		expect(frames[0]).not.toBe(frames[1]);

		let firstSettled = false;
		void first.then(() => { firstSettled = true; }, () => { firstSettled = true; });

		// The second request answers first.
		const secondBytes = new Uint8Array([2, 2, 2]);
		child.reply({ id: frames[1], ok: true, mimeType: "image/webp" }, secondBytes);
		const secondResult = await second;
		expect(secondResult.mimeType).toBe("image/webp");
		expect(secondResult.buffer.equals(Buffer.from(secondBytes))).toBe(true);
		expect(firstSettled).toBe(false);

		const firstBytes = new Uint8Array([1, 1]);
		child.reply({ id: frames[0], ok: true, mimeType: "image/png" }, firstBytes);
		const firstResult = await first;
		expect(firstResult.mimeType).toBe("image/png");
		expect(firstResult.buffer.equals(Buffer.from(firstBytes))).toBe(true);
		expect(children).toHaveLength(1);
	});

	test("a reply for an unknown id is dropped and the real reply still lands", async () => {
		const { worker, children } = makeWorker();
		const pending = worker.encodeBest(JOB);
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");
		const child = children[0];
		const id = writtenId(child);

		child.reply({ id: id + 5000, ok: true, mimeType: "image/webp" }, new Uint8Array([9, 9, 9]));
		await turn(3);
		child.reply({ id, ok: true, mimeType: "image/jpeg" }, new Uint8Array([4, 4]));

		const result = await pending;
		expect(result.mimeType).toBe("image/jpeg");
		expect(result.buffer.equals(Buffer.from([4, 4]))).toBe(true);
	});

	test("a duplicate reply settles its request once", async () => {
		const { worker, children } = makeWorker();
		let settlements = 0;
		const pending = worker.encodeBest(JOB).then((image) => { settlements += 1; return image; });
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");
		const child = children[0];
		const id = writtenId(child);

		child.reply({ id, ok: true, mimeType: "image/png" }, new Uint8Array([1, 1, 1]));
		const result = await pending;
		child.reply({ id, ok: true, mimeType: "image/webp" }, new Uint8Array([2]));
		await turn(3);

		expect(settlements).toBe(1);
		expect(result.mimeType).toBe("image/png");
		expect(result.buffer.equals(Buffer.from([1, 1, 1]))).toBe(true);
	});

	test("a worker exit rejects the requests it owned", async () => {
		const { worker, children } = makeWorker();
		const first = worker.encodeBest(JOB);
		await until(() => children[0]?.stdin.frames.length === 1, "the first request frame");
		const second = worker.encodeBest(JOB);
		await until(() => children[0]?.stdin.frames.length === 2, "the second request frame");

		// Capture both settlements before the exit: both rejections land in the same tick.
		const firstOutcome = settle(first);
		const secondOutcome = settle(second);
		children[0].emit("exit", 1, null);
		expect((await rejectionOf(firstOutcome)).message).toMatch(/exited/);
		expect((await rejectionOf(secondOutcome)).message).toMatch(/exited/);
	});

	test("a worker error rejects the requests it owned", async () => {
		const { worker, children } = makeWorker();
		const pending = settle(worker.encodeBest(JOB));
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");

		children[0].emit("error", new Error("spawn failed"));
		expect((await rejectionOf(pending)).message).toBe("spawn failed");
	});

	test("the next request starts a replacement and the old child's late exit is ignored", async () => {
		const { worker, children } = makeWorker();
		const doomed = settle(worker.encodeBest(JOB));
		await until(() => children[0]?.stdin.frames.length === 1, "the first request frame");
		children[0].emit("exit", 1, null);
		await rejectionOf(doomed);

		const replacement = worker.encodeBest(JOB);
		await until(() => children.length === 2, "the replacement spawn");
		await until(() => children[1].stdin.frames.length === 1, "the replacement request frame");

		// The dead worker reports its failure late: the new request must not move.
		let replacementSettled = false;
		void replacement.then(() => { replacementSettled = true; }, () => { replacementSettled = true; });
		children[0].emit("exit", 1, null);
		children[0].emit("error", new Error("late worker failure"));
		await turn(5);
		expect(replacementSettled).toBe(false);

		children[1].reply({ id: writtenId(children[1]), ok: true, mimeType: "image/webp" }, new Uint8Array([7, 7]));
		const result = await replacement;
		expect(result.mimeType).toBe("image/webp");
	});

	/** Ways a fake worker can be dead while its 'exit' event never arrived. */
	const DEATH_SHAPES: Array<[string, (child: FakeChild) => void]> = [
		["exitCode 0 already set", (child) => { child.exitCode = 0; }],
		["signalCode SIGKILL already set", (child) => { child.signalCode = "SIGKILL"; }],
		["stdin already destroyed", (child) => { child.stdin.destroy(); }],
	];

	for (const [label, die] of DEATH_SHAPES) {
		test("a worker that died silently (" + label + ") is replaced instead of reused", async () => {
			const { worker, children, calls } = makeWorker();

			const first = settle(worker.encodeBest(JOB));
			await until(() => children.length === 1, "the first spawn");
			await until(() => children[0].stdin.frames.length === 1, "the first request frame");
			answerRequest(children[0], 0, "image/png", [1]);
			expect((await imageOf(first)).mimeType).toBe("image/png");

			// Dead, but no 'exit' event has reached the client yet.
			die(children[0]);
			expect(children[0].kills).toEqual([]);

			const second = settle(worker.encodeBest(JOB));
			await until(() => children.length === 2, "a replacement worker for the silently dead one");
			await until(() => children[1].stdin.frames.length === 1, "the replacement request frame");
			// The dead worker must not have been handed the new request.
			expect(children[0].stdin.frames).toHaveLength(1);

			answerRequest(children[1], 0, "image/webp", [2, 2]);
			expect((await imageOf(second)).mimeType).toBe("image/webp");
			expect(calls).toHaveLength(2);
		});
	}

	test("a live worker is reused instead of being replaced", async () => {
		const { worker, children, calls } = makeWorker();

		const first = settle(worker.encodeBest(JOB));
		await until(() => children.length === 1, "the first spawn");
		await until(() => children[0].stdin.frames.length === 1, "the first request frame");
		answerRequest(children[0], 0, "image/png", [1]);
		expect((await imageOf(first)).mimeType).toBe("image/png");

		const second = settle(worker.encodeBest(JOB));
		await until(() => children[0].stdin.frames.length === 2, "the second request frame on the same worker");
		expect(children).toHaveLength(1);
		answerRequest(children[0], 1, "image/webp", [2]);
		expect((await imageOf(second)).mimeType).toBe("image/webp");

		expect(children).toHaveLength(1);
		expect(calls).toHaveLength(1);
	});

	test("a worker handle without exit facts at all is still reused", async () => {
		// The reuse check reads exitCode/signalCode loosely on purpose: a handle that
		// never had those properties is alive, not dead. A strict !== null here would
		// replace a healthy worker on every request.
		const children: BareChild[] = [];
		const calls: SpawnCall[] = [];
		const worker = new ImageWorker({
			node: NODE,
			script: SCRIPT,
			environment: DEFAULT_ENVIRONMENT,
			onStderr: () => {},
			launch: (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
				calls.push({ command, args, options });
				const child = new BareChild();
				children.push(child);
				return child as unknown as ChildProcess;
			},
		});

		const first = settle(worker.encodeBest(JOB));
		await until(() => children.length === 1, "the first spawn");
		await until(() => children[0].stdin.frames.length === 1, "the first request frame");
		answerRequest(children[0], 0, "image/png", [1]);
		expect((await imageOf(first)).mimeType).toBe("image/png");

		// Premise of this case: the handle really has no exit facts.
		expect("exitCode" in children[0]).toBe(false);
		expect("signalCode" in children[0]).toBe(false);

		const second = settle(worker.encodeBest(JOB));
		await until(() => children[0].stdin.frames.length === 2, "the second request frame on the bare handle");
		expect(children).toHaveLength(1);
		answerRequest(children[0], 1, "image/webp", [2]);
		expect((await imageOf(second)).mimeType).toBe("image/webp");

		expect(children).toHaveLength(1);
		expect(calls).toHaveLength(1);
	});

	test("a worker handle without a stdin pipe is not declared dead", async () => {
		// Requirement: a handle with no stdin is not a corpse. Treating it as dead would
		// spawn a fresh process on every request; the request itself still fails on the
		// closed channel, and that is the only observable effect.
		const children: PipeChildless[] = [];
		const calls: SpawnCall[] = [];
		const worker = new ImageWorker({
			node: NODE,
			script: SCRIPT,
			environment: DEFAULT_ENVIRONMENT,
			onStderr: () => {},
			launch: (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
				calls.push({ command, args, options });
				const child = new PipeChildless();
				children.push(child);
				return child as unknown as ChildProcess;
			},
		});

		const first = settle(worker.encodeBest(JOB));
		await until(() => children.length === 1, "the first spawn");
		await rejectionOf(first);

		const second = settle(worker.encodeBest(JOB));
		await rejectionOf(second);
		expect(children).toHaveLength(1);
		expect(calls).toHaveLength(1);
	});

	test("a corrupt reply stream fails the channel and rejects the request", async () => {
		const { worker, children } = makeWorker();
		const pending = settle(worker.encodeBest(JOB));
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");
		const child = children[0];

		child.stdout.write(Buffer.from([0, 0, 0, 3, 0, 0, 0]));
		await rejectionOf(pending);
		expect(child.kills).toContain("SIGKILL");
	});

	test("an unreadable reply header fails the channel too", async () => {
		const { worker, children } = makeWorker();
		const pending = settle(worker.encodeBest(JOB));
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");
		const child = children[0];

		child.reply({ id: "not-a-number", ok: true, mimeType: "image/png" });
		await rejectionOf(pending);
		expect(child.kills).toContain("SIGKILL");
	});

	test("worker stderr reaches onStderr", async () => {
		const seen: string[] = [];
		const { worker, children } = makeWorker({ onStderr: (chunk: string) => { seen.push(chunk); } });
		const pending = worker.encodeBest(JOB);
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");

		children[0].stderr.write("sharp: libvips warning");
		await until(() => seen.join("").includes("sharp: libvips warning"), "the forwarded stderr chunk");

		children[0].reply({ id: writtenId(children[0]), ok: true, mimeType: "image/png" }, new Uint8Array([1]));
		await pending;
	});

	test("only the worker's own environment variables and an empty NODE_OPTIONS are passed", async () => {
		const environment: NodeJS.ProcessEnv = {
			PATH: "/usr/bin",
			HOME: "/home/tester",
			TMPDIR: "/tmp",
			TMP: "/tmp",
			TEMP: "/tmp",
			LANG: "en_US.UTF-8",
			LC_ALL: "en_US.UTF-8",
			XDG_RUNTIME_DIR: "/run/user/1000",
			NODE_OPTIONS: "--require /opt/evil-hook.cjs",
			NODE_PATH: "/opt/host-modules",
			SECRET_TOKEN: "do-not-leak",
			ELECTRON_RUN_AS_NODE: "1",
		};
		const { worker, children, calls } = makeWorker({ environment });
		const pending = worker.encodeBest(JOB);
		await until(() => children.length === 1, "the spawn");

		const env = calls[0].options.env as Record<string, string | undefined>;
		expect(env.PATH).toBe("/usr/bin");
		expect(env.HOME).toBe("/home/tester");
		expect(env.TMPDIR).toBe("/tmp");
		expect(env.TMP).toBe("/tmp");
		expect(env.TEMP).toBe("/tmp");
		expect(env.LANG).toBe("en_US.UTF-8");
		expect(env.LC_ALL).toBe("en_US.UTF-8");
		expect(env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
		expect(env.NODE_OPTIONS).toBe("");
		expect(env.NODE_PATH).toBeUndefined();
		expect(env.SECRET_TOKEN).toBeUndefined();
		expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();

		await until(() => children[0].stdin.frames.length === 1, "the request frame");
		children[0].reply({ id: writtenId(children[0]), ok: true, mimeType: "image/png" }, new Uint8Array([1]));
		await pending;
	});

	test("without an explicit environment the host environment is the source", async () => {
		const children: FakeChild[] = [];
		const calls: SpawnCall[] = [];
		const worker = new ImageWorker({
			node: NODE,
			script: SCRIPT,
			onStderr: () => {},
			launch: (command: string, args: readonly string[], options: SpawnOptions): ChildProcess => {
				calls.push({ command, args, options });
				const child = new FakeChild();
				children.push(child);
				return child as unknown as ChildProcess;
			},
		});
		const pending = worker.encodeBest(JOB);
		await until(() => children.length === 1, "the spawn");
		const env = calls[0].options.env as Record<string, string | undefined>;
		expect(env.PATH).toBe(process.env.PATH);
		expect(env.NODE_OPTIONS).toBe("");

		await until(() => children[0].stdin.frames.length === 1, "the request frame");
		children[0].reply({ id: writtenId(children[0]), ok: true, mimeType: "image/png" }, new Uint8Array([1]));
		await pending;
	});

	test("an idle worker releases the event loop and an in-flight request retains it", async () => {
		const { worker, children } = makeWorker();
		const pending = worker.encodeBest(JOB);
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");
		expect(children[0].referenced).toBe(true);

		children[0].reply({ id: writtenId(children[0]), ok: true, mimeType: "image/png" }, new Uint8Array([1]));
		await pending;
		expect(children[0].referenced).toBe(false);
	});

	test("a write that reports backpressure holds the next frame until drain", async () => {
		const { worker, children } = makeWorker();
		const first = worker.encodeBest(JOB);
		await until(() => children[0]?.stdin.frames.length === 1, "the first request frame");
		const child = children[0];
		child.stdin.blockWrites(1);

		// The blocked write is already buffered by the stream; what must wait for
		// drain is the frame queued behind it.
		const second = worker.encodeBest({ ...JOB, targetWidth: 320 });
		const third = worker.encodeBest({ ...JOB, targetWidth: 160 });
		await turn(20);
		expect(child.stdin.frames).toHaveLength(2);

		child.stdin.fireDrain();
		await until(() => child.stdin.frames.length === 3, "the withheld request frame after drain");
		const ids = writtenFrames(child).map((frame) => frame.header.id);
		expect(ids).toHaveLength(3);
		expect(ids[0]).toBeLessThan(ids[1]);
		expect(ids[1]).toBeLessThan(ids[2]);

		child.reply({ id: ids[0], ok: true, mimeType: "image/png" }, new Uint8Array([1]));
		child.reply({ id: ids[1], ok: true, mimeType: "image/webp" }, new Uint8Array([2]));
		child.reply({ id: ids[2], ok: true, mimeType: "image/jpeg" }, new Uint8Array([3]));
		expect((await first).mimeType).toBe("image/png");
		expect((await second).mimeType).toBe("image/webp");
		expect((await third).mimeType).toBe("image/jpeg");
	});

	test("dispose rejects in-flight requests and resolves once the child exits", async () => {
		const { worker, children } = makeWorker();
		const pending = settle(worker.encodeBest(JOB));
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");

		const disposal = worker.dispose();
		await rejectionOf(pending);

		let disposed = false;
		void disposal.then(() => { disposed = true; });
		await turn(10);
		expect(disposed).toBe(false);

		children[0].emit("exit", 0, null);
		await disposal;
		expect(disposed).toBe(true);
	});

	test("requests after dispose reject without spawning another worker", async () => {
		const { worker, children } = makeWorker();
		const pending = settle(worker.encodeBest(JOB));
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");

		const disposal = worker.dispose();
		children[0].emit("exit", 0, null);
		await disposal;
		await rejectionOf(pending);

		await rejectionOf(settle(worker.encodeBest(JOB)));
		expect(children).toHaveLength(1);
		expect(children[0].stdin.frames).toHaveLength(1);
	});

	test("dispose waits out its grace period, then kills the child with SIGKILL", async () => {
		const { worker, children } = makeWorker({ autoExitOnKill: true });
		const pending = settle(worker.encodeBest(JOB));
		await until(() => children[0]?.stdin.frames.length === 1, "the request frame");
		const child = children[0];

		jest.useFakeTimers();
		try {
			const disposal = worker.dispose();
			await rejectionOf(pending);
			await Promise.resolve();
			expect(child.kills).toEqual([]);

			jest.advanceTimersByTime(4999);
			expect(child.kills).toEqual([]);

			jest.advanceTimersByTime(1);
			expect(child.kills).toEqual(["SIGKILL"]);
			await disposal;
		} finally {
			jest.useRealTimers();
		}
	});
});
