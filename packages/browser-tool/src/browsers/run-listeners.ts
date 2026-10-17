/**
 * Run-scoped page-listener isolation.
 *
 * The tab worker keeps one long-lived puppeteer `Page` per tab and executes many
 * `run` cells against it. Listeners registered by a run cell used to stay
 * attached forever, so a second cell registering `page.on('dialog', d =>
 * d.accept())` produced two accepts for the same dialog. The second
 * `Dialog.accept()` throws `Cannot accept dialog which is already handled!`;
 * because that happens inside puppeteer's event dispatch it escapes as a
 * process-level `uncaughtException`/`unhandledRejection`, which DSH treats as
 * fatal and exits the host (desktop crash).
 *
 * This module installs a per-run shim over the five EventEmitter registration
 * methods that run cells may use. Registration wraps the listener so that a
 * synchronous throw or a rejected promise is reported instead of escaping, and
 * tracks the wrapper so `dispose()` can remove exactly the listeners that the
 * run added. Listeners installed before the run (the tool's own dialog handler)
 * are never touched.
 *
 * Implementation notes:
 * - No `Proxy`: puppeteer's `Page` is full of private fields (`#client` …) and a
 *   proxy would make those accesses throw. Instead the shim temporarily owns the
 *   instance properties and simply shadows the prototype methods.
 * - `once` is *not* delegated to the host's `once`: puppeteer's `once()` wraps
 *   the handler internally and its `off()` cannot find that inner wrapper, so
 *   run-end cleanup would leak it. The wrapper removes itself instead.
 * - Removal (`off`/`removeListener`) is shimmed too, so a run cell that removes
 *   its own listener removes the wrapper rather than silently failing.
 */

export type RunListenerEvent = string | symbol;
export type RunListenerErrorReporter = (event: RunListenerEvent, error: unknown) => void;

export interface RunListenerIsolation {
	/** Registration/removal methods actually shadowed on the host. */
	readonly methods: readonly string[];
	/** Number of run-registered listeners that are still attached. */
	readonly pending: number;
	/** Remove every run-registered listener and restore the host's own methods. */
	dispose(): void;
}

type Listener = (this: unknown, ...args: unknown[]) => unknown;

interface TrackedListener {
	event: RunListenerEvent;
	original: Listener;
	wrapped: Listener;
	removed: boolean;
}

interface CapturedMethod {
	value: Listener;
	descriptor: PropertyDescriptor | undefined;
}

const REGISTER_METHODS = ["on", "addListener", "prependListener"] as const;
const ONCE_METHODS = ["once", "prependOnceListener"] as const;
const REMOVE_METHODS = ["off", "removeListener"] as const;

function isThenable(value: unknown): value is PromiseLike<unknown> {
	if (value === null) return false;
	if (typeof value !== "object" && typeof value !== "function") return false;
	return typeof (value as { then?: unknown }).then === "function";
}

/**
 * Wrap every listener a run cell registers on `host` (a puppeteer page) so that
 * it can be removed at run end and so that listener errors are reported instead
 * of escaping as process-level failures.
 *
 * @param host - the page (or any EventEmitter-like object) to shim.
 * @param report - called with every suppressed listener error; must not throw.
 */
export function installRunListenerIsolation(host: object, report: RunListenerErrorReporter): RunListenerIsolation {
	const target = host as Record<string, unknown>;
	const methods = new Map<string, CapturedMethod>();
	for (const name of [...REGISTER_METHODS, ...ONCE_METHODS, ...REMOVE_METHODS]) {
		const value = target[name];
		if (typeof value !== "function") continue;
		methods.set(name, { value: value as Listener, descriptor: Object.getOwnPropertyDescriptor(target, name) });
	}
	const removalMethod = methods.has("off") ? "off" : methods.has("removeListener") ? "removeListener" : undefined;
	const installMethods: string[] = [];
	const tracked: TrackedListener[] = [];
	let forwardDepth = 0;
	let disposed = false;

	const safeReport = (event: RunListenerEvent, error: unknown): void => {
		try {
			report(event, error);
		} catch {
			// Reporting must never turn into a new process-level failure.
		}
	};

	/** Call the captured host method; nested host-internal calls pass through unwrapped. */
	const callOriginal = (name: string, args: readonly unknown[]): unknown => {
		const method = methods.get(name);
		if (!method) return undefined;
		forwardDepth++;
		try {
			return Reflect.apply(method.value, target, args as unknown[]);
		} finally {
			forwardDepth--;
		}
	};

	const removeTracked = (entry: TrackedListener): void => {
		if (entry.removed) return;
		entry.removed = true;
		if (!removalMethod) return;
		try {
			callOriginal(removalMethod, [entry.event, entry.wrapped]);
		} catch {
			// Best effort: a host that rejects removal cannot be helped here.
		}
	};

	const takeTracked = (event: RunListenerEvent, listener: unknown): TrackedListener | undefined => {
		for (let index = tracked.length - 1; index >= 0; index--) {
			const entry = tracked[index];
			if (!entry || entry.removed || entry.event !== event || entry.original !== listener) continue;
			entry.removed = true;
			return entry;
		}
		return undefined;
	};

	const invoke = (event: RunListenerEvent, listener: Listener, thisArg: unknown, args: unknown[]): unknown => {
		let result: unknown;
		try {
			result = Reflect.apply(listener, thisArg, args);
		} catch (error) {
			safeReport(event, error);
			return undefined;
		}
		if (isThenable(result)) {
			try {
				// Attaching the rejection handler marks the returned promise as handled,
				// so it can no longer surface as an unhandledRejection.
				void Promise.resolve(result).then(undefined, error => safeReport(event, error));
			} catch (error) {
				safeReport(event, error);
			}
		}
		return result;
	};

	const createTracked = (event: RunListenerEvent, listener: Listener, once: boolean): TrackedListener => {
		const entry: TrackedListener = { event, original: listener, wrapped: () => undefined, removed: false };
		let armed = once;
		entry.wrapped = function (this: unknown, ...args: unknown[]): unknown {
			if (armed) {
				armed = false;
				removeTracked(entry);
			}
			return invoke(event, listener, this, args);
		};
		return entry;
	};

	const installMethod = (name: string, kind: "register" | "once" | "remove"): void => {
		if (!methods.has(name)) return;
		const shim = function (this: unknown, event: RunListenerEvent, listener?: unknown, ...rest: unknown[]): unknown {
			if (forwardDepth > 0) return callOriginal(name, [event, listener, ...rest]);
			if (kind === "remove") {
				const entry = takeTracked(event, listener);
				return callOriginal(name, [event, entry ? entry.wrapped : listener, ...rest]);
			}
			if (typeof listener !== "function") return callOriginal(name, [event, listener, ...rest]);
			const entry = createTracked(event, listener as Listener, kind === "once");
			tracked.push(entry);
			if (kind === "register") return callOriginal(name, [event, entry.wrapped, ...rest]);
			// `once` variants: register through the matching non-once method so
			// run-end removal can find the exact function that was attached.
			const base = name === "prependOnceListener" && methods.has("prependListener")
				? "prependListener"
				: methods.has("on")
					? "on"
					: methods.has("addListener")
						? "addListener"
						: name;
			return callOriginal(base, [event, entry.wrapped, ...rest]);
		};
		try {
			Object.defineProperty(target, name, { configurable: true, enumerable: false, writable: true, value: shim });
			installMethods.push(name);
		} catch {
			// A non-configurable host method cannot be shimmed; other methods still can.
		}
	};

	for (const name of REGISTER_METHODS) installMethod(name, "register");
	for (const name of ONCE_METHODS) installMethod(name, "once");
	for (const name of REMOVE_METHODS) installMethod(name, "remove");

	const dispose = (): void => {
		if (disposed) return;
		disposed = true;
		for (const entry of tracked) removeTracked(entry);
		tracked.length = 0;
		for (const name of installMethods) {
			const method = methods.get(name);
			if (!method) continue;
			try {
				if (method.descriptor) Object.defineProperty(target, name, method.descriptor);
				else delete target[name];
			} catch {
				// Best effort restore.
			}
		}
	};

	return {
		methods: installMethods,
		get pending(): number {
			let count = 0;
			for (const entry of tracked) if (!entry.removed) count++;
			return count;
		},
		dispose,
	};
}

//
// Dialog settling
//

export interface DialogLike {
	handled?: boolean;
	accept(text?: string): Promise<void>;
	dismiss(): Promise<void>;
}

export type DialogPolicy = "accept" | "dismiss";

export type DialogSettlement =
	| { status: "handled" }
	| { status: "skipped" }
	| { status: "failed"; error: unknown };

/** Puppeteer marks a dialog `handled` as soon as accept()/dismiss() is called. */
export function isDialogAlreadyHandled(dialog: unknown): boolean {
	return typeof dialog === "object" && dialog !== null && (dialog as { handled?: unknown }).handled === true;
}

/**
 * Accept/dismiss a dialog exactly once, never throwing.
 *
 * If another listener (a stale run cell) already handled it, skip instead of
 * triggering puppeteer's `Cannot accept dialog which is already handled!`
 * assertion. Any accept/dismiss failure is returned as data, because the caller
 * runs inside puppeteer's event dispatch where a throw kills the host process.
 */
export async function settleDialog(dialog: DialogLike, policy: DialogPolicy): Promise<DialogSettlement> {
	if (isDialogAlreadyHandled(dialog)) return { status: "skipped" };
	try {
		if (policy === "accept") await dialog.accept();
		else await dialog.dismiss();
		return { status: "handled" };
	} catch (error) {
		return { status: "failed", error };
	}
}
