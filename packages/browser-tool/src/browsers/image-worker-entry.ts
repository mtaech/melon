/**
 * Image worker entry: a plain Node program (not a worker thread) that runs the
 * Sharp encode ladder for a host whose own process must not load the native
 * module.
 *
 * It reads length-prefixed requests from stdin and writes length-prefixed
 * replies to stdout, exactly as {@link ./image-worker-protocol.ts} describes;
 * diagnostics go to stderr and never to the reply channel. Nothing here imports
 * the host runtime, so the process stays a bare Node executable's payload.
 */
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import { encodeBest } from "./image-encode.js";
import type { EncodeJob } from "./image-encode.js";
import { FrameDecoder, encodeFrame } from "./image-worker-protocol.js";
import type { WorkerReplyHeader, WorkerRequestHeader } from "./image-worker-protocol.js";

/** Reply detail for a worker whose Sharp import failed: nothing can be encoded in this process. */
const SHARP_UNAVAILABLE_MESSAGE = "sharp unavailable in the image worker";

/** One decoded request: its facts plus the source bytes carried in the frame body. */
interface PendingRequest {
	header: WorkerRequestHeader;
	body: Buffer;
}

/** Ordered frame writes that respect stream backpressure until the channel fails. */
class FrameWriter {
	private pending: Promise<void> = Promise.resolve();
	private readonly abort = new AbortController();
	private broken = false;

	constructor(private readonly output: Writable, private readonly report: (error: unknown) => void) {
		output.on("error", (error: Error) => { this.fail(error); });
		output.on("close", () => { this.fail(new Error("image worker response channel closed")); });
	}

	/** Whether the channel can no longer carry frames. */
	get channelFailed(): boolean {
		return this.broken;
	}

	/** Mark the channel unusable, release pending waits, and report why. */
	fail(error: unknown): void {
		if (this.broken) return;
		this.broken = true;
		this.abort.abort();
		this.report(error);
	}

	/** Queue one reply frame; a failed channel stops writing instead of rejecting. */
	send(reply: WorkerReplyHeader, body?: Uint8Array): void {
		if (this.broken) return;
		this.pending = this.pending.then(async () => {
			if (this.output.write(encodeFrame(reply, body))) return;
			// A closed channel never drains, so waiting for backpressure ends with the channel.
			await once(this.output, "drain", { signal: this.abort.signal });
		}).catch((error: unknown) => { this.fail(error); });
	}

	/** Resolve when every queued frame is written. */
	settled(): Promise<void> {
		return this.pending;
	}
}

/**
 * Run one request and write its reply.
 * @param writer - reply channel the answer is queued on.
 * @param request - decoded request facts and source bytes.
 */
async function serve(writer: FrameWriter, request: PendingRequest): Promise<void> {
	const { header, body } = request;
	try {
		if (header.op !== "encodeBest") throw new Error(`unsupported image worker operation: ${String(header.op)}`);
		const job: EncodeJob = { ...header.job, source: body };
		const encoded = await encodeBest(job);
		if (encoded === null) {
			writer.send({ id: header.id, ok: false, message: SHARP_UNAVAILABLE_MESSAGE });
			return;
		}
		writer.send({ id: header.id, ok: true, mimeType: encoded.mimeType }, encoded.buffer);
	} catch (error) {
		writer.send({ id: header.id, ok: false, message: error instanceof Error ? error.message : String(error) });
	}
}

/**
 * Serve recompression requests until the input stream ends.
 * @param input - frame stream of requests.
 * @param output - frame stream of replies.
 * @param diagnostics - human-readable failure destination; never the reply stream.
 * @returns the process exit code: 1 for a protocol or channel failure, otherwise 0.
 */
export async function runImageWorker(input: Readable, output: Writable, diagnostics: Writable): Promise<number> {
	const writer = new FrameWriter(output, (error: unknown) => {
		diagnostics.write(`browser-tool image worker: channel failed: ${String(error)}\n`);
	});
	const queue: PendingRequest[] = [];
	let running: Promise<void> = Promise.resolve();
	const pump = async (): Promise<void> => {
		for (let request = queue.shift(); request !== undefined; request = queue.shift()) {
			await serve(writer, request);
		}
	};
	const decoder = new FrameDecoder((headerText, body) => {
		const header = JSON.parse(headerText) as WorkerRequestHeader;
		if (typeof header.id !== "number") throw new Error("image worker request carries no id");
		// Requests queue behind the running pump, so replies keep request order.
		queue.push({ header, body });
		running = running.then(pump);
	}, (error) => {
		writer.fail(error);
		input.destroy();
	});
	await new Promise<void>((resolve) => {
		input.on("data", (chunk: Buffer) => { decoder.push(chunk); });
		input.on("end", resolve);
		// A protocol failure destroys the input, which reports neither end nor error.
		input.on("close", resolve);
		input.on("error", resolve);
	});
	// Ending the input only stops new requests: queued work and its replies still complete.
	await running;
	await writer.settled();
	return writer.channelFailed ? 1 : 0;
}

/** Run the worker on this process's stdio. */
async function main(): Promise<void> {
	process.exitCode = await runImageWorker(process.stdin, process.stdout, process.stderr);
}

await main();
