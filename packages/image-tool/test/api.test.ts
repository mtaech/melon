import { describe, expect, test } from "bun:test";
import {
	buildEditForm,
	buildEditJsonBody,
	buildGenerationBody,
	describeHttpError,
	mediaTypeForPath,
	parseApiError,
	sniffMediaType,
	type ImageRequest,
} from "../src/api.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
const BASE64_PNG = Buffer.from(PNG).toString("base64");

function request(overrides: Partial<ImageRequest> = {}): ImageRequest {
	return {
		prompt: "a cat",
		model: "gpt-image-2.5-flare",
		count: 2,
		...overrides,
	};
}

describe("buildGenerationBody", () => {
	test("omits optional parameters the caller left unset", () => {
		expect(buildGenerationBody(request())).toEqual({
			model: "gpt-image-2.5-flare",
			prompt: "a cat",
			n: 2,
		});
	});

	test("passes every supported option through", () => {
		expect(buildGenerationBody(request({
			size: "2048x2048",
			quality: "xhigh",
			background: "transparent",
			outputFormat: "webp",
			outputCompression: 80,
			moderation: "low",
		}))).toMatchObject({
			size: "2048x2048",
			quality: "xhigh",
			background: "transparent",
			output_format: "webp",
			output_compression: 80,
			moderation: "low",
		});
	});

	test("never sends the retired response_format parameter", () => {
		expect(buildGenerationBody(request()).response_format).toBeUndefined();
	});
});

describe("buildEditJsonBody", () => {
	test("carries reference images as base64 data URLs", () => {
		const body = buildEditJsonBody(request({
			references: [{ bytes: PNG, mediaType: "image/png", filename: "one.png" }],
		}));
		expect(body).toMatchObject({ model: "gpt-image-2.5-flare", prompt: "a cat", n: 2 });
		expect(body.images).toEqual([{ image_url: `data:image/png;base64,${BASE64_PNG}` }]);
	});

	test("keeps one entry per reference image, in order", () => {
		const body = buildEditJsonBody(request({
			references: [
				{ bytes: PNG, mediaType: "image/png", filename: "one.png" },
				{ bytes: JPEG, mediaType: "image/jpeg", filename: "two.jpg" },
			],
		}));
		expect(body.images).toHaveLength(2);
		expect((body.images as { image_url: string }[])[1]!.image_url.startsWith("data:image/jpeg;base64,")).toBe(true);
	});
});

describe("buildEditForm", () => {
	test("carries the text fields and every reference file", () => {
		const form = buildEditForm(request({
			references: [
				{ bytes: PNG, mediaType: "image/png", filename: "one.png" },
				{ bytes: JPEG, mediaType: "image/jpeg", filename: "two.jpg" },
			],
		}));
		expect(form.get("model")).toBe("gpt-image-2.5-flare");
		expect(form.get("prompt")).toBe("a cat");
		expect(form.get("n")).toBe("2");
		const files = form.getAll("image");
		expect(files).toHaveLength(2);
		expect((files[0] as File).name).toBe("one.png");
		expect((files[0] as File).type).toBe("image/png");
		expect((files[1] as File).name).toBe("two.jpg");
	});

	test("honours the relay field spelling", () => {
		const form = buildEditForm(request({
			references: [{ bytes: PNG, mediaType: "image/png", filename: "one.png" }],
		}), "image[]");
		expect(form.getAll("image")).toHaveLength(0);
		expect(form.getAll("image[]")).toHaveLength(1);
	});
});

describe("parseApiError", () => {
	test("narrows message, code, and moderation details", () => {
		const body = JSON.stringify({
			error: {
				message: "blocked",
				type: "image_generation_user_error",
				code: "moderation_blocked",
				moderation_details: { moderation_stage: "input", categories: ["harassment", 42] },
			},
		});
		expect(parseApiError(body)).toEqual({
			message: "blocked",
			type: "image_generation_user_error",
			code: "moderation_blocked",
			moderationStage: "input",
			moderationCategories: ["harassment"],
		});
	});

	test("tolerates a non-JSON or unrelated body", () => {
		expect(parseApiError("<html>bad gateway</html>")).toEqual({});
		expect(parseApiError("{}")).toEqual({});
	});
});

describe("describeHttpError", () => {
	const moderation = JSON.stringify({
		error: {
			message: "blocked",
			type: "image_generation_user_error",
			code: "moderation_blocked",
			moderation_details: { moderation_stage: "input", categories: ["harassment"] },
		},
	});

	test("tells the model not to retry a moderation block unchanged", () => {
		const message = describeHttpError(400, moderation);
		expect(message).toContain("safety system blocked");
		expect(message).toContain("input stage");
		expect(message).toContain("harassment");
		expect(message).toContain("retrying unchanged is not allowed");
	});

	test("names the failure mode per status", () => {
		const body = JSON.stringify({ error: { message: "bad things", code: "invalid_value" } });
		expect(describeHttpError(400, body)).toContain("rejected the request");
		expect(describeHttpError(401, body)).toContain("DSH_IMAGE_API_KEY");
		expect(describeHttpError(403, body)).toContain("Organization Verification");
		expect(describeHttpError(404, body)).toContain("DSH_IMAGE_BASE_URL");
		expect(describeHttpError(410, body)).toContain("retired");
		expect(describeHttpError(429, body)).toContain("rate limit");
		expect(describeHttpError(500, body)).toContain("failed to generate");
		expect(describeHttpError(503, body)).toContain("overloaded");
		expect(describeHttpError(502, body)).toContain("HTTP 502");
	});

	test("keeps the provider message and error code", () => {
		expect(describeHttpError(400, JSON.stringify({ error: { message: "bad things", code: "invalid_value" } })))
			.toContain("bad things [invalid_value]");
	});

	test("tolerates a non-JSON body", () => {
		expect(describeHttpError(502, "<html>bad gateway</html>")).toContain("bad gateway");
	});
});

describe("media type detection", () => {
	test("sniffs the supported signatures", () => {
		expect(sniffMediaType(PNG)).toBe("image/png");
		expect(sniffMediaType(JPEG)).toBe("image/jpeg");
		expect(sniffMediaType(WEBP)).toBe("image/webp");
		expect(sniffMediaType(new Uint8Array([1, 2, 3]))).toBe("image/png");
	});

	test("trusts a known extension over the bytes", () => {
		expect(mediaTypeForPath("/tmp/a.png", JPEG)).toBe("image/png");
		expect(mediaTypeForPath("/tmp/a.PNG", JPEG)).toBe("image/png");
		expect(mediaTypeForPath("/tmp/a.jpeg", PNG)).toBe("image/jpeg");
		expect(mediaTypeForPath("/tmp/a.webp", PNG)).toBe("image/webp");
		expect(mediaTypeForPath("/tmp/a.bin", WEBP)).toBe("image/webp");
	});
});
