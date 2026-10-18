/**
 * Host side of the image worker channel.
 *
 * Sharp's prebuilt Linux binaries interpose the GLib symbols Electron leaks
 * into its process space, so decoding inside an Electron host aborts the whole
 * process; this client keeps the encode ladder in a plain Node child that never
 * loaded Electron (https://github.com/electron/electron/issues/46323). The
 * child starts lazily on the first request, is replaced automatically after it
 * dies, and never keeps an idle host's event loop alive.
 */
import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { once } from "node:events";
import type { EncodeJob, EncodedImage } from "./image-encode.js";
import { FrameDecoder, encodeFrame } from "./image-worker-protocol.js";
import type { WorkerReplyHeader, WorkerRequestHeader } from "./image-worker-protocol.js";

/** Grace a worker receives to finish queued frames before it is killed during disposal. */
const WORKER_EXIT_TIMEOUT_MS = 5_000;

/** Environment names an image worker inherits; credentials and host loader flags stay out. */
const WORKER_ENVIRONMENT_NAMES = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "XDG_RUNTIME_DIR"] as const;

/** How the host starts and talks to one image worker. */
export interface ImageWorkerOptions {
	/** Absolute plain Node executable that runs the worker. */
	node: string;
	/** Absolute worker entry path readable by that executable. */
	script: string;
	/** Host environment the worker's own variables are selected from; defaults to process.env. */
	environment?: NodeJS.ProcessEnv;
	/** Process launcher for the worker; defaults to spawn and is injectable for tests. */
	launch?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
	/** Destination for worker diagnostics; defaults to process.stderr. */
	onStderr?: (chunk: string) => void;
}

interface PendingRequest {
	/** Worker that owns this request; a replaced worker's failures leave it alone. */
	child: ChildProcess;
	resolve(image: EncodedImage): void;
	reject(error: unknown): void;
}

/** Whether one child handle can retain this process's event loop. */
function retainsLoop(value: object): value is { ref(): void } {
	return "ref" in value;
}

/** Whether one child handle can release this process's event loop. */
function releasesLoop(value: object): value is { unref(): void } {
	return "unref" in value;
}

/**
 * Release or retain this process's event loop for one worker.
 *
 * An idle worker must not keep a short-lived host — a one-shot CLI run or a
 * startup check — alive after its last request, while a request in flight must
 * keep the process running until the reply arrives. Worker stdio arrives as
 * sockets, which expose their own `ref`/`unref`; a non-piped stream has none.
 * @param child - worker whose handles change retention.
 * @param referenced - whether the worker may keep this process alive.
 */
function setWorkerReferenced(child: ChildProcess, referenced: boolean): void {
	for (const handle of [child, child.stdin, child.stdout, child.stderr]) {
		if (handle === null) continue;
		if (referenced && retainsLoop(handle)) handle.ref();
		else if (!referenced && releasesLoop(handle)) handle.unref();
	}
}

/**
 * Whether one held worker can no longer carry a request.
 *
 * A worker killed mid-write keeps `this.child` set until its `exit` event is
 * processed, while its stdin is already destroyed and its exit facts are
 * already recorded. Reusing it would attach the next request to a channel that
 * cannot be written, losing that one screenshot to the un-resized fallback even
 * though a freshly started process would have served it. Both exit facts are
 * compared loosely so a test double that omits them (undefined) still counts as
 * live, and a worker without a stdin pipe is not declared dead: there is simply
 * no channel to inspect.
 * @param child - worker currently held for reuse.
 * @returns whether the worker must be replaced instead of reused.
 */
function workerIsDead(child: ChildProcess): boolean {
	return child.exitCode != null || child.signalCode != null || child.stdin?.destroyed === true;
}

/** Run the Sharp encode ladder in a plain Node process. */
export class ImageWorker {
	private child: ChildProcess | undefined;
	private pending = new Map<number, PendingRequest>();
	private nextId = 1;
	private writes: Promise<void> = Promise.resolve();
	private inFlight = 0;
	private disposed = false;
	private readonly node: string;
	private readonly script: string;
	private readonly environment: NodeJS.ProcessEnv;
	private readonly launch: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
	private readonly onStderr: (chunk: string) => void;

	/** @param options - executable, entry, environment, and test seams for the worker. */
	constructor(options: ImageWorkerOptions) {
		this.node = options.node;
		this.script = options.script;
		this.environment = options.environment ?? process.env;
		this.launch = options.launch ?? spawn;
		this.onStderr = options.onStderr ?? ((chunk: string) => { process.stderr.write(chunk); });
	}

	/**
	 * Encode one image in the worker process.
	 * @param job - source bytes and the ladder knobs the worker needs.
	 * @returns the worker's smallest encoding within the job's budget.
	 * @throws when the request cannot be written, the worker fails, or the reply reports a failure.
	 */
	async encodeBest(job: EncodeJob): Promise<EncodedImage> {
		if (this.disposed) throw new Error("browser-tool image worker was disposed");
		const id = this.nextId;
		this.nextId += 1;
		const { source, ...facts } = job;
		const header: WorkerRequestHeader = { id, op: "encodeBest", job: facts };
		const frame = encodeFrame(header, source);
		const child = this.start();
		const reply = new Promise<EncodedImage>((resolve, reject) => {
			this.pending.set(id, { child, resolve, reject });
		});
		this.inFlight += 1;
		setWorkerReferenced(child, true);
		// One chain serializes every frame write, so the worker receives requests in request order.
		this.writes = this.writes.then(async () => {
			const stdin = child.stdin;
			if (stdin === null || stdin.destroyed) throw new Error("browser-tool image worker channel is closed");
			if (!stdin.write(frame)) await once(stdin, "drain");
		}).catch((error: unknown) => { this.reject(id, error); });
		return reply.finally(() => { this.releaseLoop(); });
	}

	/**
	 * Stop the worker and resolve only after it has exited.
	 * @returns completion after the process is gone; a worker that ignores the closing
	 *   stdin is killed once {@link WORKER_EXIT_TIMEOUT_MS} elapses.
	 */
	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		const child = this.child;
		this.child = undefined;
		this.rejectAll(new Error("browser-tool image worker stopped"));
		if (child === undefined) return;
		const exited = new Promise<void>((resolve) => { child.once("exit", () => { resolve(); }); });
		child.stdin?.end();
		const timer = setTimeout(() => { child.kill("SIGKILL"); }, WORKER_EXIT_TIMEOUT_MS);
		try {
			await exited;
		} finally {
			clearTimeout(timer);
		}
	}

	/** The live worker, started on first use; a worker that died before its exit event is replaced. */
	private start(): ChildProcess {
		const child = this.child;
		if (child !== undefined) {
			if (!workerIsDead(child)) return child;
			// Release the corpse before the replacement takes the field: the old worker's own
			// exit handler only clears `this.child` while it still owns that field.
			this.child = undefined;
		}
		const started = this.launch(this.node, [this.script], {
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				...Object.fromEntries(WORKER_ENVIRONMENT_NAMES.flatMap((name) => {
					const value = this.environment[name];
					return value === undefined ? [] : [[name, value]];
				})),
				// Host loader and inspector flags must not reach the worker's own module resolution.
				NODE_OPTIONS: "",
			},
		});
		// One decoder per child: bytes a dying worker left in its pipe can only ever
		// reach the decoder of the worker that wrote them, never a replacement's stream.
		const decoder = new FrameDecoder((headerText, body) => { this.onFrame(headerText, body); }, (error) => {
			this.rejectFrom(started, error);
			started.kill("SIGKILL");
		});
		started.stdout?.on("data", (chunk: Buffer) => { decoder.push(chunk); });
		// A worker that closes its side of the channel leaves writes to fail asynchronously.
		started.stdin?.on("error", (error: unknown) => { this.rejectFrom(started, error); });
		started.stderr?.setEncoding("utf8");
		started.stderr?.on("data", (chunk: string) => { this.onStderr(chunk); });
		started.once("exit", (code, signal) => {
			if (this.child === started) this.child = undefined;
			this.rejectFrom(started, new Error(`browser-tool image worker exited (code ${String(code)}, signal ${String(signal)})`));
		});
		started.once("error", (error) => {
			if (this.child === started) this.child = undefined;
			this.rejectFrom(started, error);
		});
		this.child = started;
		// An idle worker never holds this process open; each request retains it again.
		setWorkerReferenced(started, false);
		return started;
	}

	/** Settle the request one reply frame answers, dropping replies that answer nothing. */
	private onFrame(headerText: string, body: Buffer): void {
		const reply = JSON.parse(headerText) as WorkerReplyHeader;
		if (typeof reply.id !== "number" || typeof reply.ok !== "boolean") {
			throw new Error("browser-tool image worker sent an unreadable reply");
		}
		const pending = this.pending.get(reply.id);
		if (pending === undefined) return;
		this.pending.delete(reply.id);
		if (reply.ok) {
			if (typeof reply.mimeType !== "string") {
				pending.reject(new Error("browser-tool image worker replied without an image type"));
				return;
			}
			// `Buffer.from` copies into the same runtime shape the in-process path returns
			// (Sharp's `toBuffer()`), so callers see one type on both paths.
			pending.resolve({ buffer: Buffer.from(body), mimeType: reply.mimeType });
			return;
		}
		pending.reject(new Error(typeof reply.message === "string" ? reply.message : "browser-tool image encoding failed"));
	}

	/** Reject the one request a failed write belongs to. */
	private reject(id: number, error: unknown): void {
		const pending = this.pending.get(id);
		if (pending === undefined) return;
		this.pending.delete(id);
		pending.reject(error);
	}

	/** Release this process's event loop once no request is pending. */
	private releaseLoop(): void {
		this.inFlight -= 1;
		if (this.inFlight > 0 || this.child === undefined) return;
		setWorkerReferenced(this.child, false);
	}

	/** Reject the requests one worker owns, leaving a replacement worker's requests pending. */
	private rejectFrom(child: ChildProcess, error: unknown): void {
		for (const [id, request] of [...this.pending]) {
			if (request.child !== child) continue;
			this.pending.delete(id);
			request.reject(error);
		}
	}

	/** Reject every request, whatever worker owns it. */
	private rejectAll(error: unknown): void {
		const pending = [...this.pending.values()];
		this.pending.clear();
		for (const request of pending) request.reject(error);
	}
}
