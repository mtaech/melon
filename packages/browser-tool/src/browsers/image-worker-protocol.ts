/**
 * Length-prefixed frames between the browser tool host and the image worker.
 *
 * A frame is a big-endian payload length followed by the payload, and the
 * payload is a big-endian header length followed by the UTF-8 header JSON and
 * the raw body bytes:
 *
 * ```text
 * frame   := u32be payloadLength | payload
 * payload := u32be headerLength | headerJson(utf8) | body
 * payloadLength = 4 + headerJson.length + body.length
 * ```
 *
 * Image bytes always travel in the body; nothing is ever base64-encoded here.
 */
import { Buffer } from "node:buffer";
import type { EncodeJob } from "./image-encode.js";

/** Largest accepted frame payload; one frame carries at most one screenshot plus its facts. */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/** Facts identifying one recompression request; the source bytes travel in the frame body. */
export interface WorkerRequestHeader {
	/** Request id the reply echoes back. */
	id: number;
	/** Operation this frame asks the worker to run. */
	op: "encodeBest";
	/** Recompression facts; the source image itself is the frame body. */
	job: Omit<EncodeJob, "source">;
}

/** Worker reply to one {@link WorkerRequestHeader}; a successful reply carries encoded bytes in the body. */
export interface WorkerReplyHeader {
	/** Id of the request this reply answers. */
	id: number;
	/** Whether the operation succeeded. */
	ok: boolean;
	/** Media type of the encoded body, present when `ok` is true. */
	mimeType?: string;
	/** Failure detail, present when `ok` is false. */
	message?: string;
}

/**
 * Encode one frame.
 * @param header - JSON-serializable header; carries the request or reply facts.
 * @param body - optional raw bytes; the image itself, empty for replies that carry none.
 * @returns one frame ready to write to the channel.
 * @throws when the header or the assembled payload exceeds {@link MAX_FRAME_BYTES}.
 */
export function encodeFrame(header: object, body: Uint8Array = new Uint8Array()): Buffer {
	const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
	const bodyBytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
	const payloadLength = 4 + headerBytes.byteLength + bodyBytes.byteLength;
	if (headerBytes.byteLength > MAX_FRAME_BYTES || payloadLength > MAX_FRAME_BYTES) {
		throw new Error("image worker frame exceeds its size limit");
	}
	const frame = Buffer.allocUnsafe(4 + payloadLength);
	frame.writeUInt32BE(payloadLength, 0);
	frame.writeUInt32BE(headerBytes.byteLength, 4);
	headerBytes.copy(frame, 8);
	bodyBytes.copy(frame, 8 + headerBytes.byteLength);
	return frame;
}

type DecoderStage = "payloadLength" | "payload";

/**
 * Incremental frame parser for one channel.
 *
 * Each payload is copied once into a buffer sized from its declared length, so
 * arriving chunks never re-copy a frame body and a declared length above
 * {@link MAX_FRAME_BYTES} fails the channel instead of allocating. Any split
 * point works, including one byte at a time, and one chunk may carry many frames.
 */
export class FrameDecoder {
	private stage: DecoderStage = "payloadLength";
	private readonly lengthPrefix = Buffer.alloc(4);
	private lengthPrefixBytes = 0;
	private payload: Buffer = Buffer.alloc(0);
	private payloadLength = 0;
	private payloadBytes = 0;
	private failed = false;

	/**
	 * @param onFrame - receives one complete frame's header JSON text and body bytes.
	 * @param onError - receives the first protocol failure; the decoder is unusable afterwards.
	 */
	constructor(
		private readonly onFrame: (headerText: string, body: Buffer) => void,
		private readonly onError: (error: Error) => void,
	) {}

	/**
	 * Consume one chunk of the frame stream.
	 * @param chunk - arriving bytes, at any split point.
	 */
	push(chunk: Buffer): void {
		if (this.failed) return;
		let offset = 0;
		try {
			while (offset < chunk.byteLength) {
				if (this.stage === "payload") {
					const bytes = Math.min(this.payloadLength - this.payloadBytes, chunk.byteLength - offset);
					chunk.copy(this.payload, this.payloadBytes, offset, offset + bytes);
					this.payloadBytes += bytes;
					offset += bytes;
					if (this.payloadBytes < this.payloadLength) return;
					this.completePayload();
					continue;
				}
				const bytes = Math.min(4 - this.lengthPrefixBytes, chunk.byteLength - offset);
				chunk.copy(this.lengthPrefix, this.lengthPrefixBytes, offset, offset + bytes);
				this.lengthPrefixBytes += bytes;
				offset += bytes;
				if (this.lengthPrefixBytes < 4) return;
				this.lengthPrefixBytes = 0;
				const payloadLength = this.lengthPrefix.readUInt32BE(0);
				if (payloadLength < 4) {
					throw new Error("image worker frame declares a payload shorter than a header length");
				}
				if (payloadLength > MAX_FRAME_BYTES) {
					throw new Error("image worker frame declares an oversized payload");
				}
				this.payloadLength = payloadLength;
				this.payloadBytes = 0;
				this.payload = Buffer.allocUnsafe(payloadLength);
				this.stage = "payload";
			}
		} catch (error) {
			this.failed = true;
			this.payload = Buffer.alloc(0);
			this.payloadLength = 0;
			this.payloadBytes = 0;
			this.onError(error instanceof Error ? error : new Error(String(error)));
		}
	}

	/** Hand one fully received payload to the frame callback, or fail the channel. */
	private completePayload(): void {
		const payload = this.payload;
		this.stage = "payloadLength";
		this.payload = Buffer.alloc(0);
		this.payloadLength = 0;
		this.payloadBytes = 0;
		const headerLength = payload.readUInt32BE(0);
		if (headerLength > payload.byteLength - 4) {
			throw new Error("image worker frame declares a header longer than its payload");
		}
		const headerText = payload.toString("utf8", 4, 4 + headerLength);
		// Malformed header JSON fails the channel here, once, before any consumer sees it.
		JSON.parse(headerText);
		this.onFrame(headerText, Buffer.from(payload.subarray(4 + headerLength)));
	}
}
