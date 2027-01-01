/**
 * Reads a request body but gives up once it passes `limit` bytes. Content-Length is only a
 * shortcut: a chunked body declares none, so the bytes are counted as they arrive and the
 * rest of an oversized body is never buffered. Returns null when the body is over the limit.
 */
export async function readBoundedBody(request: Request, limit: number): Promise<Uint8Array | null> {
	if (Number(request.headers.get("content-length") ?? 0) > limit) return null;
	if (!request.body) return new Uint8Array(0);
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
	const body = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}
