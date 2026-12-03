/**
 * Smoke: after build, verify lib/client.cjs executes as a ModuleLoader bundle
 * exporting `{ name, inject, apply }` and lib/host.js imports cleanly with its exports.
 * Run with `pnpm run smoke`.
 */
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const client = path.join(root, "lib", "client.cjs");
const host = path.join(root, "lib", "host.js");

if (!existsSync(client)) throw new Error("lib/client.cjs missing — run `pnpm run build` first");
const text = readFileSync(client, "utf8");

let loaded = null;
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(entry) { loaded = entry; },
    },
  },
  console,
};
vm.runInNewContext(text, sandbox, { filename: client });

assert.ok(loaded && typeof loaded === "object", "client.cjs did not call window.__ModuleLoader__.load");
assert.strictEqual(loaded.id, "dsh-idea-git-tool");
assert.strictEqual(typeof loaded.factory, "function");

const reactStub = {
  Fragment: Symbol.for("react.fragment"),
  createElement: () => null,
  cloneElement: (el) => el,
  useEffect: () => {},
  useId: () => "id",
  useMemo: (fn) => fn(),
  useRef: (init) => ({ current: init }),
  useState: (init) => [init, () => {}],
  useSyncExternalStore: (_sub, get) => get(),
};
const mockRequire = (id) => {
  if (id === "react") return reactStub;
  if (id.startsWith("@deepseek-ai/")) return {};
  throw new Error(`unexpected external require: ${id}`);
};
const clientExports = loaded.factory(mockRequire);
assert.strictEqual(clientExports.name, "dsh-idea-git-tool");
assert.strictEqual(typeof clientExports.apply, "function");
assert.ok(Array.isArray(clientExports.inject) && clientExports.inject.length > 0);

if (!existsSync(host)) throw new Error("lib/host.js missing — run `pnpm run build` first");
const hostExports = await import(pathToFileURL(host).href);
assert.strictEqual(hostExports.name, "dsh-idea-git-tool");
assert.strictEqual(typeof hostExports.apply, "function");
assert.ok(Array.isArray(hostExports.inject) && hostExports.inject.length > 0);

console.log("smoke OK: client.cjs ModuleLoader factory & host.js exports verified");
