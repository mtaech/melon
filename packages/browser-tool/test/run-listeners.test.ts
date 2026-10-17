import { describe, expect, test } from "bun:test";
import { EventEmitter } from "puppeteer-core";
import {
	type DialogLike,
	installRunListenerIsolation,
	isDialogAlreadyHandled,
	settleDialog,
} from "../src/browsers/run-listeners.js";

/**
 * Regression tests for the DSH Desktop crash:
 *
 * Every tab is served by one long-lived worker that reuses the same puppeteer
 * Page across run cells. Two cells registering `page.on('dialog', d =>
 * d.accept())` made the second `accept()` reject with "Cannot accept dialog
 * which is already handled!", which escaped puppeteer's event dispatch as a
 * process-level uncaughtException and killed the host.
 *
 * Real host semantics (puppeteer's own EventEmitter) are used where possible so
 * the tests exercise the exact `once`/`off` behaviour the shim has to cope with.
 */

type AnyHandler = (...args: any[]) => unknown;

interface AnyEmitter {
	on(type: string, handler: AnyHandler): AnyEmitter;
	once(type: string, handler: AnyHandler): AnyEmitter;
	off(type: string, handler?: AnyHandler): AnyEmitter;
	emit(type: string, data?: unknown): unknown;
	listenerCount(type: string): number;
}

/** puppeteer-core's EventEmitter is what Page extends; use it verbatim. */
function makePuppeteerPage(): AnyEmitter {
	return new EventEmitter() as unknown as AnyEmitter;
}

/** Node-style emitter exposing all five registration aliases the shim covers. */
class NodeStyleEmitter {
	#handlers = new Map<string, AnyHandler[]>();

	on(type: string, handler: AnyHandler): this {
		this.#list(type).push(handler);
		return this;
	}

	addListener(type: string, handler: AnyHandler): this {
		return this.on(type, handler);
	}

	prependListener(type: string, handler: AnyHandler): this {
		this.#list(type).unshift(handler);
		return this;
	}

	once(type: string, handler: AnyHandler): this {
		const wrapped: AnyHandler = (...args) => {
			this.off(type, wrapped);
			handler(...args);
		};
		return this.on(type, wrapped);
	}

	prependOnceListener(type: string, handler: AnyHandler): this {
		const wrapped: AnyHandler = (...args) => {
			this.off(type, wrapped);
			handler(...args);
		};
		return this.prependListener(type, wrapped);
	}

	off(type: string, handler?: AnyHandler): this {
		const handlers = this.#handlers.get(type);
		if (!handlers) return this;
		if (handler === undefined) {
			this.#handlers.delete(type);
			return this;
		}
		const index = handlers.lastIndexOf(handler);
		if (index >= 0) handlers.splice(index, 1);
		return this;
	}

	removeListener(type: string, handler?: AnyHandler): this {
		return this.off(type, handler);
	}

	emit(type: string, ...args: unknown[]): void {
		for (const handler of [...(this.#handlers.get(type) ?? [])]) handler(...args);
	}

	listenerCount(type: string): number {
		return this.#handlers.get(type)?.length ?? 0;
	}

	#list(type: string): AnyHandler[] {
		let handlers = this.#handlers.get(type);
		if (!handlers) {
			handlers = [];
			this.#handlers.set(type, handlers);
		}
		return handlers;
	}
}

interface FakeDialog extends DialogLike {
	handled: boolean;
	accepts: number;
	dismissals: number;
}

/** Mirrors puppeteer's Dialog: the second accept() rejects. */
function makeDialog(): FakeDialog {
	const dialog: FakeDialog = {
		handled: false,
		accepts: 0,
		dismissals: 0,
		async accept(): Promise<void> {
			if (dialog.handled) throw new Error("Cannot accept dialog which is already handled!");
			dialog.handled = true;
			dialog.accepts++;
		},
		async dismiss(): Promise<void> {
			if (dialog.handled) throw new Error("Cannot dismiss dialog which is already handled!");
			dialog.handled = true;
			dialog.dismissals++;
		},
	};
	return dialog;
}

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 25));

describe("run listener isolation", () => {
	test("a dialog listener from the previous run is gone before the next run", async () => {
		const page = makePuppeteerPage();
		const toolHandler: AnyHandler = () => {};
		page.on("dialog", toolHandler); // installed before any run (the tool's own handler)

		const dialog = makeDialog();
		let firstRunCalls = 0;
		const firstRun = installRunListenerIsolation(page, () => {});
		page.on("dialog", (d: FakeDialog) => {
			firstRunCalls++;
			return d.accept();
		});
		expect(firstRun.pending).toBe(1);
		firstRun.dispose();
		expect(page.listenerCount("dialog")).toBe(1); // only the tool handler is left

		const secondRun = installRunListenerIsolation(page, () => {});
		let secondRunCalls = 0;
		page.on("dialog", (d: FakeDialog) => {
			secondRunCalls++;
			return d.accept();
		});
		page.emit("dialog", dialog);
		await tick();

		// The first run's listener must not fire at all — this is what used to make
		// the second accept() reject and crash the host.
		expect(firstRunCalls).toBe(0);
		expect(secondRunCalls).toBe(1);
		expect(dialog.accepts).toBe(1);
		secondRun.dispose();
		expect(page.listenerCount("dialog")).toBe(1);
		expect(secondRun.pending).toBe(0);
	});

	test("two listeners accepting the same dialog report the assert instead of escaping", async () => {
		const page = makePuppeteerPage();
		const errors: unknown[] = [];
		const run = installRunListenerIsolation(page, (_event, error) => errors.push(error));
		const dialog = makeDialog();
		page.on("dialog", (d: FakeDialog) => d.accept());
		page.on("dialog", (d: FakeDialog) => d.accept());

		expect(() => page.emit("dialog", dialog)).not.toThrow();
		await tick();

		expect(dialog.accepts).toBe(1);
		expect(errors).toHaveLength(1);
		expect((errors[0] as Error).message).toBe("Cannot accept dialog which is already handled!");
		run.dispose();
	});

	test("puppeteer's once() cannot be removed by its handler, so the shim does not delegate to it", () => {
		const page = makePuppeteerPage();
		const handler: AnyHandler = () => {};
		page.once("dialog", handler);
		page.off("dialog", handler);
		// Raw puppeteer semantics: off() cannot find the internal once wrapper.
		expect(page.listenerCount("dialog")).toBe(1);
	});

	test("once() registered in a run is removed at dispose instead of leaking", () => {
		const page = makePuppeteerPage();
		const run = installRunListenerIsolation(page, () => {});
		let calls = 0;
		page.once("dialog", () => {
			calls++;
		});
		expect(run.pending).toBe(1);
		run.dispose();
		expect(page.listenerCount("dialog")).toBe(0);
		expect(run.pending).toBe(0);
		page.emit("dialog", {});
		expect(calls).toBe(0);
	});

	test("once() fires at most once and unregisters itself", () => {
		const page = makePuppeteerPage();
		const run = installRunListenerIsolation(page, () => {});
		let calls = 0;
		page.once("dialog", () => {
			calls++;
		});
		page.emit("dialog", {});
		page.emit("dialog", {});
		expect(calls).toBe(1);
		expect(page.listenerCount("dialog")).toBe(0);
		run.dispose();
	});

	test("page.off() during the run removes the wrapper", () => {
		const page = makePuppeteerPage();
		const run = installRunListenerIsolation(page, () => {});
		const handler: AnyHandler = () => {};
		page.on("response", handler);
		expect(page.listenerCount("response")).toBe(1);
		page.off("response", handler);
		expect(page.listenerCount("response")).toBe(0);
		expect(run.pending).toBe(0);
		run.dispose();
	});

	test("listeners registered before the run are untouched and still removable", () => {
		const page = makePuppeteerPage();
		const toolHandler: AnyHandler = () => {};
		page.on("dialog", toolHandler);
		const run = installRunListenerIsolation(page, () => {});
		page.on("dialog", () => {
			throw new Error("run listener");
		});
		expect(page.listenerCount("dialog")).toBe(2);
		run.dispose();
		expect(page.listenerCount("dialog")).toBe(1);
		page.off("dialog", toolHandler);
		expect(page.listenerCount("dialog")).toBe(0);
	});

	test("dispose() restores the host's own methods and is idempotent", () => {
		const page = makePuppeteerPage();
		const originalOn = page.on;
		const originalOff = page.off;
		const run = installRunListenerIsolation(page, () => {});
		expect(page.on).not.toBe(originalOn);
		expect(page.off).not.toBe(originalOff);
		run.dispose();
		expect(page.on).toBe(originalOn);
		expect(page.off).toBe(originalOff);
		run.dispose();
	});

	test("every registration alias is wrapped and removed", async () => {
		const page = new NodeStyleEmitter();
		const run = installRunListenerIsolation(page, () => {});
		const seen: string[] = [];
		page.on("e", () => seen.push("on"));
		page.addListener("e", () => seen.push("addListener"));
		page.prependListener("e", () => seen.push("prependListener"));
		page.once("e", () => seen.push("once"));
		page.prependOnceListener("e", () => seen.push("prependOnceListener"));
		expect(run.methods).toEqual(
			expect.arrayContaining(["on", "addListener", "prependListener", "once", "prependOnceListener", "off", "removeListener"]),
		);
		expect(run.pending).toBe(5);
		page.emit("e");
		await Promise.resolve();
		expect(seen).toEqual(["prependOnceListener", "prependListener", "on", "addListener", "once"]);
		expect(run.pending).toBe(3); // the two once-variants retired themselves
		run.dispose();
		expect(page.listenerCount("e")).toBe(0);
	});

	test("a host without event methods is a no-op", () => {
		const run = installRunListenerIsolation({}, () => {});
		expect(run.methods).toEqual([]);
		expect(run.pending).toBe(0);
		run.dispose();
	});
});

describe("listener error containment", () => {
	test("a synchronous throw is reported and does not propagate", () => {
		const page = makePuppeteerPage();
		const errors: unknown[] = [];
		const run = installRunListenerIsolation(page, (_event, error) => errors.push(error));
		page.on("boom", () => {
			throw new Error("sync boom");
		});
		expect(() => page.emit("boom", {})).not.toThrow();
		expect((errors[0] as Error).message).toBe("sync boom");
		run.dispose();
	});

	test("a rejected promise from a listener is reported, not left unhandled", async () => {
		const page = makePuppeteerPage();
		const errors: unknown[] = [];
		const run = installRunListenerIsolation(page, (_event, error) => errors.push(error));
		page.on("boom", async () => {
			throw new Error("async boom");
		});
		page.on("boom", () => Promise.reject(new Error("rejected boom")));
		page.emit("boom", {});
		await tick();
		const messages = errors.map(error => (error as Error).message).sort();
		expect(messages).toEqual(["async boom", "rejected boom"]);
		run.dispose();
	});

	test("a throwing reporter cannot escape either", () => {
		const page = makePuppeteerPage();
		const run = installRunListenerIsolation(page, () => {
			throw new Error("reporter boom");
		});
		page.on("boom", () => {
			throw new Error("listener boom");
		});
		expect(() => page.emit("boom", {})).not.toThrow();
		run.dispose();
	});

	test("listener failures never surface as uncaughtException/unhandledRejection", async () => {
		const page = makePuppeteerPage();
		const uncaught: unknown[] = [];
		const unhandled: unknown[] = [];
		const onUncaught = (error: unknown): void => void uncaught.push(error);
		const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
		process.on("uncaughtException", onUncaught);
		process.on("unhandledRejection", onUnhandled);
		try {
			const run = installRunListenerIsolation(page, () => {});
			page.on("boom", () => {
				throw new Error("sync boom");
			});
			page.on("boom", async () => {
				throw new Error("async boom");
			});
			page.emit("boom", {});
			await tick();
			run.dispose();
			// A stale listener from a finished run must not survive either.
			page.emit("boom", {});
			await tick();
		} finally {
			process.off("uncaughtException", onUncaught);
			process.off("unhandledRejection", onUnhandled);
		}
		expect(uncaught).toEqual([]);
		expect(unhandled).toEqual([]);
	});
});

describe("settleDialog", () => {
	test("skips an already handled dialog instead of asserting", async () => {
		const dialog = makeDialog();
		dialog.handled = true;
		expect(await settleDialog(dialog, "accept")).toEqual({ status: "skipped" });
		expect(dialog.accepts).toBe(0);
	});

	test("accepts once, then reports skipped", async () => {
		const dialog = makeDialog();
		expect(await settleDialog(dialog, "accept")).toEqual({ status: "handled" });
		expect(dialog.accepts).toBe(1);
		expect(await settleDialog(dialog, "accept")).toEqual({ status: "skipped" });
	});

	test("dismisses per policy", async () => {
		const dialog = makeDialog();
		expect(await settleDialog(dialog, "dismiss")).toEqual({ status: "handled" });
		expect(dialog.dismissals).toBe(1);
	});

	test("an accept failure is returned as data, never thrown", async () => {
		const dialog: FakeDialog = {
			...makeDialog(),
			async accept(): Promise<void> {
				throw new Error("page went away");
			},
		};
		const outcome = await settleDialog(dialog, "accept");
		expect(outcome.status).toBe("failed");
		expect(((outcome as { error: Error }).error).message).toBe("page went away");
	});

	test("isDialogAlreadyHandled only trusts handled === true", () => {
		expect(isDialogAlreadyHandled({ handled: true })).toBe(true);
		expect(isDialogAlreadyHandled({ handled: false })).toBe(false);
		expect(isDialogAlreadyHandled({})).toBe(false);
		expect(isDialogAlreadyHandled(null)).toBe(false);
		expect(isDialogAlreadyHandled("handled")).toBe(false);
	});
});
