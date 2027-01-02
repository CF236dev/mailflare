/** Headers a sender can write but only the receiving side may vouch for. */
const UNTRUSTED_HEADERS = ["authentication-results", "received-spf", "arc-authentication-results", "received"];

/** Header map in the shape the Worker handler provides: lower-cased names, folded lines joined. */
function parseHeaders(raw: Uint8Array): Record<string, string> {
	const text = new TextDecoder("latin1").decode(raw.subarray(0, Math.min(raw.length, 256 * 1024)));
	const end = text.search(/\r?\n\r?\n/);
	const block = (end >= 0 ? text.slice(0, end) : text).replace(/\r?\n[ \t]+/g, " ");
	const headers: Record<string, string> = {};
	for (const line of block.split(/\r?\n/)) {
		const index = line.indexOf(":");
		if (index <= 0) continue;
		const name = line.slice(0, index).trim().toLowerCase();
		if (!(name in headers)) headers[name] = line.slice(index + 1).trim();
	}
	return headers;
}

/** The headers of a message that came straight from the sender, without the ones it has no authority to write. */
export function senderHeaders(raw: Uint8Array): Record<string, string> {
	const headers = parseHeaders(raw);
	for (const name of UNTRUSTED_HEADERS) delete headers[name];
	return headers;
}
