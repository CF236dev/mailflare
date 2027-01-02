import type { messages } from "@/db/schema";
import { describeErrorForLog } from "@/lib/email/safe-error";
import type { JmapContext } from "./types";

type MessageRow = typeof messages.$inferSelect;
export type StoredHeaders = Record<string, string>;

const HEADER_SCAN_BYTES = 64 * 1024;
const MAX_HEADER_VALUE = 8 * 1024;
const READ_CONCURRENCY = 10;

/** Headers the sender writes and we serve as written. */
const RAW_HEADERS = new Set(["auto-submitted", "precedence", "list-id", "list-unsubscribe", "x-auto-response-suppress"]);
/** Only the receiving side may vouch for these, so the copies inside the message are never served. */
const RETURN_PATH = "return-path";
const AUTHENTICATION_RESULTS = "authentication-results";

function headerNames(properties: string[]): string[] {
	return properties.filter((property) => property.startsWith("header:")).map((property) => (property.split(":")[1] ?? "").toLowerCase());
}

/** The wanted headers of a raw message (last instance wins, RFC 8621 §4.1.3), or null when the header block is cut short. */
export function readRawHeaders(raw: ArrayBuffer): StoredHeaders | null {
	const text = new TextDecoder().decode(raw);
	const end = text.search(/\r?\n\r?\n/);
	if (end === -1 && raw.byteLength >= HEADER_SCAN_BYTES) return null;
	const found: StoredHeaders = {};
	for (const line of (end === -1 ? text : text.slice(0, end)).replace(/\r?\n(?=[ \t])/g, "").split(/\r?\n/)) {
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const name = line.slice(0, colon).trim().toLowerCase();
		if (RAW_HEADERS.has(name)) found[name] = line.slice(colon + 1).trim().slice(0, MAX_HEADER_VALUE);
	}
	return found;
}

/** SPF, DKIM and DMARC as verified on arrival, from the signals the spam analysis stored. */
export function authenticationResults(spamSignals: string | null): string | null {
	if (!spamSignals) return null;
	let signals: unknown;
	try {
		signals = JSON.parse(spamSignals);
	} catch {
		return null;
	}
	if (!Array.isArray(signals)) return null;
	const ids = new Set(signals.map((signal) => (signal as { id?: unknown } | null)?.id));
	const results = ["spf", "dkim", "dmarc"].flatMap((method) => (ids.has(`${method}_failed`) ? [`${method}=fail`] : ids.has(`${method}_passed`) ? [`${method}=pass`] : []));
	return results.length ? `mailflare; ${results.join("; ")}` : null;
}

async function readStored(ctx: JmapContext, row: MessageRow): Promise<StoredHeaders> {
	if (row.direction !== "inbound" || !row.rawR2Key) return {};
	try {
		const object = await ctx.env.BUCKET.get(row.rawR2Key, { range: { offset: 0, length: HEADER_SCAN_BYTES } });
		if (!object) return {};
		const headers = readRawHeaders(await object.arrayBuffer());
		// Without the whole header block a client cannot tell an automatic message apart, so it gets no address to answer.
		if (!headers) return {};
		const returnPath = object.customMetadata?.returnpath;
		return returnPath ? { ...headers, [RETURN_PATH]: returnPath } : headers;
	} catch (error) {
		console.error(`Header read failed for ${row.id}`, describeErrorForLog(error));
		return {};
	}
}

/** Headers kept outside the message columns, read only when a requested property needs them. */
export async function loadStoredHeaders(ctx: JmapContext, rows: MessageRow[], properties: string[]): Promise<Map<string, StoredHeaders>> {
	const names = headerNames(properties);
	const result = new Map<string, StoredHeaders>();
	const needsObject = names.some((name) => name === RETURN_PATH || RAW_HEADERS.has(name));
	if (!needsObject && !names.includes(AUTHENTICATION_RESULTS)) return result;
	for (let offset = 0; offset < rows.length; offset += READ_CONCURRENCY) {
		await Promise.all(rows.slice(offset, offset + READ_CONCURRENCY).map(async (row) => {
			const headers = needsObject ? await readStored(ctx, row) : {};
			const authentication = row.direction === "inbound" ? authenticationResults(row.spamSignals) : null;
			result.set(row.id, authentication ? { ...headers, [AUTHENTICATION_RESULTS]: authentication } : headers);
		}));
	}
	return result;
}
