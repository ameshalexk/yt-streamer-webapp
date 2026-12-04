import assert from "node:assert/strict";
import { createCipheriv, createHash, createHmac, timingSafeEqual } from "node:crypto";

function feedbackKeys() {
	const data = Buffer.concat([Buffer.from([1, 0, 0]), Buffer.alloc(16), Buffer.from([1, 0])]);
	const derived = createHmac("sha256", Buffer.alloc(32)).update(data).digest();
	const key = derived.subarray(0, 16);
	const iv = derived.subarray(16, 32);
	const material = createHash("sha256").update(Buffer.concat([key, iv])).digest();
	const gmacKey = Buffer.alloc(16);
	for (let i = 0; i < gmacKey.length; i++) gmacKey[i] = material[i] ^ material[i + 16];
	return { key, iv, gmacKey };
}

function counterAdd(base, value) {
	const out = Buffer.from(base);
	let carry = BigInt(value);
	for (let i = 0; i < out.length && carry > 0n; i++) {
		const sum = BigInt(out[i]) + carry;
		out[i] = Number(sum & 255n);
		carry = sum >> 8n;
	}
	return out;
}

export function decryptFeedbackHistory(packet) {
	assert.equal(packet[0], 1, "Datagram must be a feedback history packet");
	const keyPos = packet.readUInt32BE(4);
	const { key, iv, gmacKey } = feedbackKeys();
	const gmacIv = counterAdd(iv, BigInt(Math.floor(keyPos / 16)));
	const gmac = createCipheriv("aes-128-gcm", gmacKey, gmacIv, { authTagLength: 4 });
	const authenticatedHeader = Buffer.from(packet);
	authenticatedHeader.fill(0, 8, 12);
	gmac.setAAD(authenticatedHeader);
	gmac.final();
	assert.ok(timingSafeEqual(gmac.getAuthTag(), packet.subarray(8, 12)), "Native Takion GMAC must authenticate");

	const payload = Buffer.from(packet.subarray(12));
	const cryptoOffset = keyPos + 16;
	for (let offset = 0; offset < payload.length;) {
		const absoluteOffset = cryptoOffset + offset;
		const counter = counterAdd(iv, BigInt(Math.floor(absoluteOffset / 16)));
		const blockOffset = absoluteOffset % 16;
		const aes = createCipheriv("aes-128-ecb", key, null);
		aes.setAutoPadding(false);
		const stream = Buffer.concat([aes.update(counter), aes.final()]);
		const chunkLength = Math.min(16 - blockOffset, payload.length - offset);
		for (let i = 0; i < chunkLength; i++) payload[offset + i] ^= stream[blockOffset + i];
		offset += chunkLength;
	}
	return payload;
}

export function feedbackHistoryEvents(packet) {
	const payload = decryptFeedbackHistory(packet);
	const events = [];
	for (let offset = 0; offset + 2 < payload.length; offset++) {
		if (payload[offset] === 0x80 && payload[offset + 1] >= 0x80 && payload[offset + 1] <= 0x8f)
			events.push({ code: payload[offset + 1], state: payload[offset + 2] });
	}
	return events;
}
