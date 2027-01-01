import { and, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { outboundJobs } from "@/db/schema";
import type { InboundRecoveryResult } from "@/lib/email/inbound-recovery";

const MINUTE_MS = 60 * 1000;

export type DeliverySignals = {
	event: "delivery.signals";
	/** Sends that failed in the last 15 minutes. */
	sendFailed15m: number;
	/** Sends finished in the last hour, and how many of them failed. */
	sendFinished60m: number;
	sendFailed60m: number;
	/** Sends whose time has come and that are not finished, and for how long the oldest has waited. */
	sendWaiting: number;
	sendOldestWaitSeconds: number;
	/** Raw mail in the bucket that this round could not turn into a message; null when the bucket or the database did not answer. */
	inboundUnprocessed: number | null;
};

/** Counts for the log-based alerts: numbers only, no address, id or subject. */
export async function collectDeliverySignals(env: CloudflareEnv, inbound: InboundRecoveryResult | null, now = new Date()): Promise<DeliverySignals> {
	const db = getDb(env);
	const ago = (minutes: number) => new Date(now.getTime() - minutes * MINUTE_MS);
	const count = sql<number>`count(*)`;
	const finished = (statuses: Array<"sent" | "failed">, minutes: number) =>
		db.select({ n: count }).from(outboundJobs).where(and(inArray(outboundJobs.status, statuses), gte(outboundJobs.updatedAt, ago(minutes))));
	const [failed15, finished60, failed60, waiting] = await Promise.all([
		finished(["failed"], 15),
		finished(["sent", "failed"], 60),
		finished(["failed"], 60),
		db
			.select({
				n: count,
				// A scheduled send starts to wait at its hour, not when it was written.
				since: sql<number | null>`min(coalesce(${outboundJobs.scheduledAt}, ${outboundJobs.createdAt}))`,
			})
			.from(outboundJobs)
			.where(and(
				or(eq(outboundJobs.status, "queued"), eq(outboundJobs.status, "sending")),
				or(isNull(outboundJobs.scheduledAt), lte(outboundJobs.scheduledAt, now)),
			)),
	]);
	const since = waiting[0]?.since;
	return {
		event: "delivery.signals",
		sendFailed15m: Number(failed15[0]?.n ?? 0),
		sendFinished60m: Number(finished60[0]?.n ?? 0),
		sendFailed60m: Number(failed60[0]?.n ?? 0),
		sendWaiting: Number(waiting[0]?.n ?? 0),
		sendOldestWaitSeconds: since == null ? 0 : Math.max(0, Math.floor(now.getTime() / 1000) - Number(since)),
		inboundUnprocessed: inbound && inbound.failed + inbound.skipped,
	};
}
