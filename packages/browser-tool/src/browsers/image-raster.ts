/**
 * Sharp dispatch: run the encode ladder in this process, or in a plain-Node
 * worker process started beside this module.
 *
 * Electron on Linux links the system GLib and leaks its symbols into the
 * process space, where they interpose the GLib that Sharp's prebuilt libvips
 * links statically; the first image Sharp touches aborts the whole process
 * (https://github.com/electron/electron/issues/46323). Every other runtime
 * keeps the in-process path, which costs one library load and no second
 * process. This mirrors the DSH attachment store's raster runner
 * (`@deepseek-ai/dsh-attachment-local`), which splits for the same reason.
 * @module
 */
import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeBest, sharpLoadState } from "./image-encode.js";
import type { EncodedImage, EncodeJob } from "./image-encode.js";
import { ImageWorker } from "./image-worker-client.js";

/** Worker entry the package build emits beside this module. */
const WORKER_FILENAME = "image-worker-entry.js";

/** Environment variable naming the plain Node executable that runs the worker. */
const WORKER_NODE_ENV = "DSH_BROWSER_NODE";

/** Environment variables naming a DSH runtime that ships a plain Node executable. */
const RUNTIME_ENVS = ["DSH_PRIMARY_RUNTIME", "DSH_BUNDLED_PRIMARY_RUNTIME"] as const;

/** Relative path of the plain Node executable inside a DSH primary runtime. */
const RUNTIME_NODE_PATH = join("dependencies", "node", "bin", process.platform === "win32" ? "node.exe" : "node");

/**
 * Physical sibling of one archived path.
 *
 * A packaged Electron host reads its own files from `app.asar` through the ASAR
 * layer, which no other process can use; packagers unpack the files a plain
 * Node child opens into `app.asar.unpacked` beside the archive.
 * @param resolved - absolute path that may contain an `app.asar` segment.
 * @returns the `app.asar.unpacked` sibling path, or undefined for a real path.
 */
export function unpackedSibling(resolved: string): string | undefined {
	const marker = `${sep}app.asar${sep}`;
	const index = resolved.indexOf(marker);
	if (index === -1) return undefined;
	return `${resolved.slice(0, index)}${sep}app.asar.unpacked${sep}${resolved.slice(index + marker.length)}`;
}

/**
 * Absolute worker entry a plain Node child can open.
 * @param moduleUrl - `import.meta.url` of the built module that needs the entry.
 * @param exists - existence probe for candidate paths.
 * @returns absolute path of the worker entry.
 * @throws when the built entry, or the unpacked copy a packaged host needs, is missing.
 */
export function workerEntryPath(moduleUrl: string = import.meta.url, exists: (path: string) => boolean = existsSync): string {
	const resolved = fileURLToPath(new URL(`./${WORKER_FILENAME}`, moduleUrl));
	const packaged = unpackedSibling(resolved);
	if (packaged !== undefined) {
		if (exists(packaged)) return packaged;
		throw new Error(`browser-tool: image worker requires the unpacked entry, missing ${packaged}`);
	}
	if (exists(resolved)) return resolved;
	throw new Error(`browser-tool: image worker requires the built entry, missing ${resolved}`);
}

/**
 * Whether this process must run Sharp work elsewhere.
 *
 * Only Electron on Linux links the conflicting GLib, so every other runtime
 * keeps the in-process path.
 * @param versions - runtime version facts; defaults to this process.
 * @param platform - runtime platform; defaults to this process.
 * @returns whether the encode ladder needs a separate plain-Node process.
 */
export function rasterWorkerRequired(
	versions: Readonly<Partial<NodeJS.ProcessVersions>> = process.versions,
	platform: NodeJS.Platform = process.platform,
): boolean {
	return versions.electron !== undefined && platform === "linux";
}

/**
 * Plain Node executable that runs the worker on this host.
 *
 * Candidates are tried in order: an explicit `DSH_BROWSER_NODE`, then the Node
 * bundled in a DSH primary runtime. Electron's own binary is never a candidate —
 * it is the process that must not load Sharp.
 * @param environment - environment the candidates are read from.
 * @param exists - existence probe for candidates.
 * @returns absolute path of the first existing candidate, or undefined when none does.
 */
export function resolveWorkerNode(
	environment: NodeJS.ProcessEnv = process.env,
	exists: (path: string) => boolean = existsSync,
): string | undefined {
	const candidates: string[] = [];
	const explicit = environment[WORKER_NODE_ENV]?.trim();
	if (explicit) candidates.push(explicit);
	for (const name of RUNTIME_ENVS) {
		const runtime = environment[name]?.trim();
		if (runtime) candidates.push(join(runtime, RUNTIME_NODE_PATH));
	}
	for (const candidate of candidates) {
		if (exists(candidate)) return candidate;
	}
	return undefined;
}

let worker: ImageWorker | undefined;
let workerNode: string | undefined;
let refusal: string | undefined;
const warned = new Set<string>();

/** Report one host condition once per process, however many screenshots follow. */
function warnOnce(reason: string): void {
	if (warned.has(reason)) return;
	warned.add(reason);
	console.error(`[browser-tool:info] ${reason}`);
}

/** Once-per-process explanation of why Sharp work cannot leave this process. */
function refuse(reason: string): void {
	if (refusal !== undefined) return;
	refusal = reason;
	warnOnce(`${reason}; screenshots pass through un-resized`);
}

/**
 * Run the encode ladder in a plain Node worker.
 * @param node - absolute plain Node executable.
 * @param environment - host environment the worker's own variables are selected from.
 * @param script - absolute worker entry; defaults to the built entry beside this module.
 * @returns the worker later dispatches stay routed to.
 */
export function installImageWorker(
	node: string,
	environment: NodeJS.ProcessEnv = process.env,
	script: string = workerEntryPath(),
): ImageWorker {
	refusal = undefined;
	if (worker !== undefined) return worker;
	worker = new ImageWorker({ node, script, environment });
	workerNode = node;
	return worker;
}

/**
 * Stop the worker and return this process to the in-process path.
 * @returns completion once the worker process has exited.
 */
export async function disposeImageWorker(): Promise<void> {
	const running = worker;
	worker = undefined;
	workerNode = undefined;
	refusal = undefined;
	await running?.dispose();
}

/** Resolve the worker, or refuse this host once with an actionable reason. */
function activeWorker(): ImageWorker | undefined {
	if (worker !== undefined) return worker;
	if (refusal !== undefined) return undefined;
	const node = resolveWorkerNode();
	if (node === undefined) {
		refuse(`Electron on Linux cannot load Sharp in-process and no plain Node executable was found (set ${WORKER_NODE_ENV} or DSH_PRIMARY_RUNTIME)`);
		return undefined;
	}
	try {
		return installImageWorker(node, process.env, workerEntryPath());
	} catch (error) {
		refuse(error instanceof Error ? error.message : String(error));
		return undefined;
	}
}

/**
 * Encode one image wherever this host allows Sharp to run.
 *
 * Delegated failures never fail a screenshot: the caller receives `null` and
 * hands back the original bytes, exactly as when Sharp is missing altogether.
 * @param job - resolved source bytes and ladder knobs.
 * @returns the smallest encoded candidate, or null when this host has no encoder.
 */
export async function encodeWithSharp(job: EncodeJob): Promise<EncodedImage | null> {
	if (!rasterWorkerRequired()) return await encodeBest(job);
	const active = activeWorker();
	if (active === undefined) return null;
	try {
		return await active.encodeBest(job);
	} catch (error) {
		warnOnce(`sharp worker failed (${error instanceof Error ? error.message : String(error)}); screenshot passes through un-resized`);
		return null;
	}
}

/** Read-only dispatch facts for tests and the regression check. */
export function _rasterStateForTest(): { mode: "in-process" | "worker"; node?: string; refused?: string } {
	if (!rasterWorkerRequired()) return { mode: "in-process" };
	return {
		mode: "worker",
		...(workerNode === undefined ? {} : { node: workerNode }),
		...(refusal === undefined ? {} : { refused: refusal }),
	};
}

/** Re-exported so callers need one import for the whole encoder surface. */
export { sharpLoadState };
