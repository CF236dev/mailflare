import { and, asc, eq, lte } from "drizzle-orm";
import { getDb } from "@/db";
import { outboundJobs } from "@/db/schema";
import { describeErrorForLog } from "./safe-error";
import { processOutboundQueue, type OutboundQueueMessage } from "./send";

/** Leaves a job that just came due to the queue's own timer. */
const GRACE_MS = 60 * 1000;
const BATCH = 50;

/**
 * Sends scheduled and undo-send messages whose time passed while nothing was left to wake
 * them: the self-hosted queue lives in memory, so a restart drops its timers. The consumer
 * claims a job (queued -> sending) before delivering, so this cannot send what a timer or a
 * cancel already took. A job found in "sending" is left alone on purpose: the provider may
 * have accepted it before the process stopped, and sending again could deliver it twice.
 */
export async function recoverOverdueSends(env: CloudflareEnv, now = new Date()): Promise<{ processed: number; failed: number }> {
	const due = await getDb(env)
		.select({ id: outboundJobs.id, messageId: outboundJobs.messageId, scheduledAt: outboundJobs.scheduledAt })
		.from(outboundJobs)
		.where(and(eq(outboundJobs.status, "queued"), lte(outboundJobs.scheduledAt, new Date(now.getTime() - GRACE_MS))))
		// A job whose attachment could not be read has a fresh updatedAt and waits behind the others.
		.orderBy(asc(outboundJobs.updatedAt), asc(outboundJobs.scheduledAt))
		.limit(BATCH);
	const result = { processed: 0, failed: 0 };
	for (const job of due) {
		if (!job.messageId || !job.scheduledAt) continue;
		const payload: OutboundQueueMessage = { kind: "email.scheduled", jobId: job.id, messageId: job.messageId, scheduledAt: job.scheduledAt.toISOString() };
		try {
			await processOutboundQueue(env, payload);
			result.processed += 1;
		} catch (error) {
			result.failed += 1;
			console.error(`Overdue send failed for job ${job.id}`, describeErrorForLog(error));
		}
	}
	return result;
}
