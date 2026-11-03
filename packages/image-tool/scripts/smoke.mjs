/**
 * End-to-end smoke: boot the built plugin against a local fake Images API and
 * fake Host services, then exercise the tool calls and the settings routes that
 * the browser half drives. No network and no real API key — `pnpm run smoke`
 * loads `lib/`, so it exercises the compiled artifact.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

// 1x1 transparent PNG.
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

let failures = 0;

function check(label, condition, detail) {
	if (condition) {
		console.log(`[smoke] ok: ${label}`);
		return;
	}
	failures += 1;
	console.error(`[smoke] FAIL: ${label}${detail === undefined ? "" : ` — ${detail}`}`);
}

/** One captured request. */
const requests = [];

const server = createServer((request, response) => {
	const chunks = [];
	request.on("data", (chunk) => chunks.push(chunk));
	request.on("end", () => {
		const body = Buffer.concat(chunks);
		requests.push({ url: request.url, headers: request.headers, body });
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }));
	});
});

/** Fake Host web-server registration capture. */
const routes = [];
const webServer = {
	register(route) {
		routes.push(route);
		return () => {};
	},
};
const settingsCalls = [];
const settings = {
	async mutate(ns, ops) { settingsCalls.push({ ns, ops }); },
};

/**
 * Invoke one settings route as the browser would.
 * @param {Function} handler - the registered Node handler.
 * @param {string} method - HTTP method.
 * @param {string} path - path below the route prefix.
 * @param {unknown} [body] - JSON body.
 */
async function call(handler, method, path, body) {
	return await new Promise((resolve, reject) => {
		const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
		request.method = method;
		request.url = path;
		const response = {
			status: 0,
			writeHead(status) { this.status = status; },
			end(payload) {
				resolve({ status: this.status, body: payload ? JSON.parse(payload) : null });
			},
		};
		Promise.resolve(handler(request, response)).catch(reject);
	});
}

/** Build the parsed config Cordis would hand `apply` for this smoke. */
function config(overrides = {}) {
	const values = {
		enabled: true,
		apiKey: "",
		apiKeyFile: "",
		baseUrl: "",
		model: "gpt-image-2.5-flare",
		outputDir: "",
		timeoutMs: 30_000,
		editsTransport: "json",
		multipartImageField: "image",
		...overrides,
	};
	return {
		enabled: values.enabled,
		apiKey: values.apiKey,
		apiKeyFile: values.apiKeyFile,
		// Volatile references expose only `get()`; a plain capture is enough here.
		baseUrl: { get: () => values.baseUrl },
		model: { get: () => values.model },
		outputDir: values.outputDir,
		timeoutMs: values.timeoutMs,
		editsTransport: values.editsTransport,
		multipartImageField: values.multipartImageField,
	};
}

/** The Host context the plugin's `apply` needs, with the routes it registers. */
function context() {
	const registrations = [];
	return {
		registrations,
		fiber: { entry: { options: { id: "dsh-image-tool" } } },
		get(service) {
			if (service === "tools") return { register: (definition) => registrations.push(definition) };
			if (service === "attachments") return attachments;
			if (service === "settings") return settings;
			return undefined;
		},
		inject(names, callback) {
			if (!names.includes("webServer")) return;
			callback({
				webServer,
				effect(effect) { effect(); },
			});
		},
	};
}

const attachments = {
	async saveImages(inputs) {
		return inputs.map((input, index) => ({
			attachmentId: `sha256:smoke-${index}`,
			mediaType: input.mediaType,
			bytes: input.data.byteLength,
			width: 1,
			height: 1,
			...(input.name === undefined ? {} : { name: input.name }),
		}));
	},
};

const workdir = await mkdtemp(join(tmpdir(), "dsh-image-tool-smoke-"));
const keyPath = join(workdir, "api-key.txt");
const referencePath = join(workdir, "reference.png");
await writeFile(referencePath, PNG);

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;

try {
	const plugin = await import("../lib/index.js");
	check("module exports name", plugin.name === "dsh-image-tool", JSON.stringify(plugin.name));
	check("module injects tools and attachments", JSON.stringify(plugin.inject) === JSON.stringify(["tools", "attachments"]), JSON.stringify(plugin.inject));
	const clientBundle = await readFile(new URL("../lib/client.cjs", import.meta.url), "utf8").catch(() => "");
	check("client half registers under the package name", clientBundle.includes('id: "dsh-image-tool"') && clientBundle.includes("__ModuleLoader__.load"), "lib/client.cjs missing its ModuleLoader registration");

	const ctx = context();
	plugin.apply(ctx, config({ apiKeyFile: keyPath, baseUrl, outputDir: workdir }));
	const tool = ctx.registrations[0];
	check("tool registered", tool?.name === "generate_image", String(tool?.name));
	const [settingsRoute] = routes;
	check("settings route registered on the web server", settingsRoute?.path === "/plugins/dsh-image-tool/api" && typeof settingsRoute.handler === "function", String(settingsRoute?.path));

	const exec = { signal: new AbortController().signal, agent: { session: { header: { cwd: workdir } } } };

	// --- missing key ---------------------------------------------------------
	let missing;
	try { await tool.execute({ prompt: "a cat" }, exec); } catch (error) { missing = error; }
	check("a missing key is a model-readable failure", missing?.name === "ToolError" && /no images API key configured/.test(missing.message), String(missing?.message));

	// --- settings: read initial state ---------------------------------------
	const initial = await call(settingsRoute.handler, "GET", `/plugins/dsh-image-tool/api/config`);
	check("GET /config reports the endpoint and no key", initial.status === 200 && initial.body.baseUrl === baseUrl && initial.body.apiKey.configured === false, JSON.stringify(initial.body));
	check("GET /config reports a writable settings service", initial.body.settingsWritable === true, JSON.stringify(initial.body));
	check("GET /config reports the model and its source", initial.body.model === "gpt-image-2.5-flare" && initial.body.modelSource === "config", JSON.stringify(initial.body));

	// --- settings: save the key, then generate with it ----------------------
	const savedKey = await call(settingsRoute.handler, "PUT", "/plugins/dsh-image-tool/api/key", { apiKey: "sk-from-card\n" });
	check("PUT /key stores the key", savedKey.status === 200 && savedKey.body.apiKey.configured === true && savedKey.body.apiKey.source === "file", JSON.stringify(savedKey.body));
	check("the key file holds the trimmed key", (await readFile(keyPath, "utf8")) === "sk-from-card", await readFile(keyPath, "utf8"));

	const result = await tool.execute({ prompt: "a smoke-test cat", n: 1 }, exec);
	check("generation reports one image", result.images?.length === 1, JSON.stringify(result.images));
	const saved = await readFile(result.images[0].path);
	check("image bytes written to disk", saved.equals(PNG), `${saved.byteLength} vs ${PNG.byteLength}`);
	check("request used the saved key", requests.at(-1)?.headers.authorization === "Bearer sk-from-card", requests.at(-1)?.headers.authorization);
	check("request hit the generations endpoint", requests.at(-1)?.url === "/v1/images/generations", requests.at(-1)?.url);

	const blocks = tool.output.render({ prompt: "x" }, result);
	check("render emits one text and one image block", blocks.length === 2 && blocks[0].type === "text" && blocks[1].type === "image", JSON.stringify(blocks.map((block) => block.type)));

	// --- settings: save an endpoint, then edit with a reference ------------
	const savedUrl = await call(settingsRoute.handler, "PUT", "/plugins/dsh-image-tool/api/config", { baseUrl: `${baseUrl}/` });
	check("PUT /config targets the plugin namespace", savedUrl.status === 200 && settingsCalls.at(-1)?.ns === "dsh-image-tool", JSON.stringify(settingsCalls.at(-1)));
	check("PUT /config records the normalized URL", JSON.stringify(settingsCalls.at(-1)?.ops) === JSON.stringify([{ op: "set", path: ["baseUrl"], value: baseUrl }]), JSON.stringify(settingsCalls.at(-1)?.ops));

	const savedModel = await call(settingsRoute.handler, "PUT", "/plugins/dsh-image-tool/api/config", { model: " gpt-image-2 " });
	check("PUT /config records the model", savedModel.status === 200 && JSON.stringify(settingsCalls.at(-1)?.ops) === JSON.stringify([{ op: "set", path: ["model"], value: "gpt-image-2" }]), JSON.stringify(settingsCalls.at(-1)?.ops));

	const edited = await tool.execute({ prompt: "keep the cat", reference_images: ["reference.png"], dest: "edited.png" }, exec);
	check("edits default to JSON", requests.at(-1)?.url === "/v1/images/edits" && requests.at(-1)?.headers["content-type"].startsWith("application/json"), requests.at(-1)?.url);
	check("edits saved to the requested file", edited.images[0].path === join(workdir, "edited.png"), edited.images[0].path);

	// --- settings: reset the endpoint and clear the key ---------------------
	const reset = await call(settingsRoute.handler, "PUT", "/plugins/dsh-image-tool/api/config", { baseUrl: null });
	check("PUT /config null resets only the endpoint", reset.status === 200 && JSON.stringify(settingsCalls.at(-1)?.ops) === JSON.stringify([{ op: "unset", path: ["baseUrl"] }]), JSON.stringify(settingsCalls.at(-1)?.ops));

	const cleared = await call(settingsRoute.handler, "DELETE", "/plugins/dsh-image-tool/api/key");
	check("DELETE /key clears the key", cleared.status === 200 && cleared.body.apiKey.configured === false, JSON.stringify(cleared.body));
	let afterClear;
	try { await tool.execute({ prompt: "a cat" }, exec); } catch (error) { afterClear = error; }
	check("clearing the key takes effect without restart", /no images API key configured/.test(String(afterClear?.message)), String(afterClear?.message));

	// --- route refusals -----------------------------------------------------
	const badUrl = await call(settingsRoute.handler, "PUT", "/plugins/dsh-image-tool/api/config", { baseUrl: "relay.example/v1" });
	check("PUT /config refuses an unusable URL", badUrl.status === 400 && /http/.test(String(badUrl.body?.error)), JSON.stringify(badUrl.body));
	const unknown = await call(settingsRoute.handler, "GET", `/plugins/dsh-image-tool/api/nope`);
	check("unknown route answers 404", unknown.status === 404, String(unknown.status));

	// --- error path ---------------------------------------------------------
	server.removeAllListeners("request");
	server.on("request", (request, response) => {
		request.resume();
		response.writeHead(400, { "Content-Type": "application/json" });
		response.end(JSON.stringify({ error: { message: "blocked", code: "moderation_blocked" } }));
	});
	await call(settingsRoute.handler, "PUT", "/plugins/dsh-image-tool/api/key", { apiKey: "sk-again" });
	let failure;
	try { await tool.execute({ prompt: "forbidden" }, exec); } catch (error) { failure = error; }
	check("HTTP 400 is surfaced as a model-readable failure", failure?.name === "ToolError" && /safety system blocked/.test(failure.message), String(failure?.message));
} finally {
	await new Promise((resolve) => server.close(resolve));
	await rm(workdir, { recursive: true, force: true });
}

if (failures === 0) {
	console.log("[smoke] OK");
} else {
	console.error(`[smoke] ${failures} check(s) failed`);
	process.exitCode = 1;
}
