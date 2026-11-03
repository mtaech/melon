import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { extensionFor, generatedStem, planDestinations, resolveToCwd } from "../src/paths.js";

const neverADirectory = () => false;

describe("resolveToCwd", () => {
	test("keeps absolute paths and resolves relative ones", () => {
		expect(resolveToCwd("/tmp/a.png", "/work")).toBe("/tmp/a.png");
		expect(resolveToCwd("a.png", "/work")).toBe(join("/work", "a.png"));
	});
});

describe("extensionFor", () => {
	test("maps every supported output format", () => {
		expect(extensionFor("png")).toBe(".png");
		expect(extensionFor("jpeg")).toBe(".jpg");
		expect(extensionFor("webp")).toBe(".webp");
	});
});

describe("planDestinations", () => {
	test("generates a stem under the default directory when no dest is given", () => {
		const [path] = planDestinations({ dest: undefined, cwd: "/work", count: 1, extension: ".png", defaultDir: "", isDirectory: neverADirectory });
		expect(path.startsWith(join("/work", "image-"))).toBe(true);
		expect(path.endsWith(".png")).toBe(true);
	});

	test("uses the configured output directory over the session cwd", () => {
		const outputDir = join(process.env.HOME ?? "/home", "pics");
		const [path] = planDestinations({ dest: undefined, cwd: "/work", count: 1, extension: ".png", defaultDir: outputDir, isDirectory: neverADirectory });
		expect(path.startsWith(join(outputDir, "image-"))).toBe(true);
	});

	test("a file dest without an extension gains one", () => {
		const [path] = planDestinations({ dest: "out/cat", cwd: "/work", count: 1, extension: ".png", defaultDir: "", isDirectory: neverADirectory });
		expect(path).toBe("/work/out/cat.png");
	});

	test("a file dest keeps its own extension", () => {
		const [path] = planDestinations({ dest: "out/cat.webp", cwd: "/work", count: 1, extension: ".png", defaultDir: "", isDirectory: neverADirectory });
		expect(path).toBe("/work/out/cat.webp");
	});

	test("an existing directory dest receives one generated file", () => {
		const [path] = planDestinations({
			dest: "out",
			cwd: "/work",
			count: 1,
			extension: ".png",
			defaultDir: "",
			isDirectory: () => true,
		});
		expect(path.startsWith("/work/out/image-")).toBe(true);
		expect(path.endsWith(".png")).toBe(true);
	});

	test("a trailing separator forces directory handling", () => {
		const [path] = planDestinations({ dest: "out/", cwd: "/work", count: 1, extension: ".png", defaultDir: "", isDirectory: neverADirectory });
		expect(path.startsWith("/work/out/image-")).toBe(true);
	});

	test("several images get distinct numbered files", () => {
		const paths = planDestinations({ dest: "out/scene.png", cwd: "/work", count: 3, extension: ".png", defaultDir: "", isDirectory: neverADirectory });
		expect(paths).toEqual(["/work/out/scene-1.png", "/work/out/scene-2.png", "/work/out/scene-3.png"]);
		expect(new Set(paths).size).toBe(3);
	});

	test("the generated stem is unique enough to avoid collisions", () => {
		const stems = new Set(Array.from({ length: 50 }, () => generatedStem()));
		expect(stems.size).toBe(50);
		expect([...stems].every((stem) => /^image-\d{8}-\d{6}-[0-9a-f]{6}$/.test(stem))).toBe(true);
	});
});
