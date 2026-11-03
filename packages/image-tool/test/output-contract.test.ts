import { describe, expect, test } from "bun:test";
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from "@deepseek-ai/dsh-tools";
import { outputSchema, type ImageToolValue } from "../src/index.js";

const compiled = valueSchemaSpecToJsonSchema(outputSchema);
const check = (value: unknown): string[] => validateJsonSchemaValue(compiled, value, "");

const ATTACHMENT = { attachmentId: "sha256:abc", mediaType: "image/png", bytes: 9, width: 1, height: 1, name: "cat.png" };

describe("image tool output contract", () => {
	test("a successful generation validates", () => {
		const value: ImageToolValue = {
			ok: true,
			model: "gpt-image-1",
			images: [{
				path: "/work/image-a.png",
				mediaType: "image/png",
				bytes: 9,
				width: 1,
				height: 1,
				attachment: ATTACHMENT,
			}],
		};
		expect(check(value)).toEqual([]);
	});

	test("an optional revisedPrompt is allowed but never required", () => {
		const value: ImageToolValue = {
			ok: true,
			model: "gpt-image-1",
			images: [{
				path: "/work/image-a.png",
				mediaType: "image/png",
				bytes: 9,
				width: 1,
				height: 1,
				attachment: ATTACHMENT,
				revisedPrompt: "a cat wearing a hat",
			}],
		};
		expect(check(value)).toEqual([]);
		expect(Object.hasOwn(value.images![0]!, "revisedPrompt")).toBe(true);
	});

	test("a failed call carries only ok and message", () => {
		expect(check({ ok: false, model: "gpt-image-1", message: "no key" })).toEqual([]);
	});

	test("a missing required field is rejected", () => {
		expect(check({ ok: true })).not.toEqual([]);
	});
});
