import { and, asc, eq, gte, lte, or } from "drizzle-orm";
import { getDb } from "@/db";
import { webhookDeliveries, webhooks } from "@/db/schema";
import { describeErrorForLog } from "./safe-error";
import { runDelivery } from "./webhooks";

const MINUTE_MS = 60 * 1000;
/** Leaves a retry that just came due to the queue's own timer. */
const GRACE_MS = MINUTE_MS;
/** A first attempt ends within seconds; one still pending after this was cut by a stop. */
const PENDING_MS = 5 * MINUTE_MS;
/** While claimed, no other round picks the row; long enough for one attempt. */
const CLAIM_MS = 5 * MINUTE_MS;
/** Older events are left for the manual retry button instead of surprising the receiver. */
const MAX_AGE_MS = 24 * 60 * MINUTE_MS;
const BATCH = 20;

/**
 * Retries webhooks whose time passed while nothing was left to wake them: the self-hosted
 * queue lives in memory, so a restart drops its timers. Each row is claimed by moving its
 * `nextRetryAt` forward before the call. Receivers may still see a repeat when the stop
 * happened after they answered; `X-Email-Platform-Delivery` stays the same for them to tell.
 */
export async function recoverOverdueWebhooks(env: CloudflareEnv, now = new Date()): Promise<{ processed: number; failed: number }> {
	const db = getDb(env);
	const at = (offset: number) => new Date(now.getTime() + offset);
	const overdue = or(
		and(eq(webhookDeliveries.status, "retrying"), lte(webhookDeliveries.nextRetryAt, at(-GRACE_MS))),
		and(eq(webhookDeliveries.status, "pending"), lte(webhookDeliveries.createdAt, at(-PENDING_MS))),
	);
	const due = await db
		.select({ id: webhookDeliveries.id })
		.from(webhookDeliveries)
		.innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
		.where(and(eq(webhooks.enabled, true), gte(webhookDeliveries.createdAt, at(-MAX_AGE_MS)), overdue))
		.orderBy(asc(webhookDeliveries.createdAt))
		.limit(BATCH);
	const result = { processed: 0, failed: 0 };
	await Promise.all(due.map(async ({ id }) => {
		try {
			const [claimed] = await db
				.update(webhookDeliveries)
				.set({ status: "retrying", nextRetryAt: at(CLAIM_MS) })
				.where(and(eq(webhookDeliveries.id, id), overdue))
				.returning({ id: webhookDeliveries.id });
			if (!claimed) return;
			await runDelivery(env, id);
			result.processed += 1;
		} catch (error) {
			result.failed += 1;
			console.error(`Overdue webhook failed for delivery ${id}`, describeErrorForLog(error));
		}
	}));
	return result;
}
