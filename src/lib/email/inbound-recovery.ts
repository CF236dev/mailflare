import { inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { messages } from "@/db/schema";
import { mailObjectPrefixes } from "@/lib/storage/cartorio-buckets";
import { processInboundMessage, type InboundQueueMessage } from "./inbound";
import { describeErrorForLog } from "./safe-error";

const PREFIX = "inbound/";
/** Longer than the queue keeps retrying a job, so a recovery run never races a live one. */
const MIN_AGE_MS = 5 * 60 * 1000;
const PAGE = 100;
const MAX_PAGES = 20;
/** D1 allows 100 bound parameters per statement. */
const LOOKUP_BATCH = 50;

let running = false;

export type InboundRecoveryResult = { recovered: number; failed: number; skipped: number };

/**
 * Processes raw mail under `inbound/` that no stored message refers to. The self-hosted
 * queue lives in memory and gives up after a few retries, so a restart or a database outage
 * leaves accepted mail in the bucket with nothing left to deliver it. The envelope comes from
 * the object's own metadata, and the consumer dedupes by mailbox and key, so running this
 * again for the same object stores nothing twice. An object that fails stays for the next run;
 * `sweepOrphanedRawMail` removes what is still unclaimed after its own, much longer, age.
 */
export async function recoverUnprocessedInbound(
	env: CloudflareEnv,
	now = new Date(),
	process: (env: CloudflareEnv, payload: InboundQueueMessage) => Promise<void> = processInboundMessage,
): Promise<InboundRecoveryResult> {
	const result: InboundRecoveryResult = { recovered: 0, failed: 0, skipped: 0 };
	// One run at a time: an overlapping run would process the same objects in parallel.
	if (running) return result;
	running = true;
	try {
		const prefixes = mailObjectPrefixes(env, PREFIX);
		for (const prefix of prefixes) {
			try {
				await recoverPrefix(env, prefix, now, process, result);
			} catch (error) {
				// With one bucket the caller reports it; with several, the others still have to run.
				if (prefixes.length === 1) throw error;
				result.failed += 1;
				console.error(`Inbound recovery failed for ${prefix}`, describeErrorForLog(error));
			}
		}
		return result;
	} finally {
		running = false;
	}
}

async function recoverPrefix(
	env: CloudflareEnv,
	prefix: string,
	now: Date,
	process: (env: CloudflareEnv, payload: InboundQueueMessage) => Promise<void>,
	result: InboundRecoveryResult,
): Promise<void> {
	const db = getDb(env);
	let cursor: string | undefined;
	for (let page = 0; page < MAX_PAGES; page += 1) {
		const listing = await env.BUCKET.list({ prefix, cursor, limit: PAGE });
		const old = listing.objects.filter((object) => now.getTime() - object.uploaded.getTime() > MIN_AGE_MS).map((object) => object.key);
		for (let index = 0; index < old.length; index += LOOKUP_BATCH) {
			const batch = old.slice(index, index + LOOKUP_BATCH);
			const referenced = await db.select({ key: messages.rawR2Key }).from(messages).where(inArray(messages.rawR2Key, batch));
			const kept = new Set(referenced.map((row) => row.key));
			for (const rawR2Key of batch) {
				if (kept.has(rawR2Key)) continue;
				try {
					const envelope = (await env.BUCKET.head(rawR2Key))?.customMetadata;
					// Without the envelope there is no recipient to deliver to; the sweep removes it later.
					if (!envelope?.from || !envelope.to) {
						result.skipped += 1;
						continue;
					}
					await process(env, { from: envelope.from, to: envelope.to, rawR2Key });
					result.recovered += 1;
				} catch (error) {
					result.failed += 1;
					// The key locates the object; the envelope and the content stay out of the log.
					console.error(`Inbound recovery failed for ${rawR2Key}`, describeErrorForLog(error));
				}
			}
		}
		if (!listing.truncated || !listing.cursor) break;
		cursor = listing.cursor;
	}
}
