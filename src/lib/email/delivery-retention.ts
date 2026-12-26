import { and, inArray, lt, ne } from "drizzle-orm";
import { getDb } from "@/db";
import { outboundJobs, webhookDeliveries } from "@/db/schema";

const DAY_MS = 24 * 60 * 60 * 1000;
/** D1 allows 100 bound parameters per statement. */
const BATCH = 50;
const MAX_BATCHES = 40;
const EMPTY_PAYLOAD = "{}";

/** Days from an environment value. Anything but a whole number from 1 up means the routine stays off. */
export function retentionDays(value: string | undefined): number | null {
	const raw = value?.trim();
	return raw && /^[1-9]\d{0,4}$/.test(raw) ? Number(raw) : null;
}

/**
 * Optional upkeep of delivery records, off until each variable is set:
 * - `OUTBOUND_PAYLOAD_RETENTION_DAYS` empties the copy of the message kept in finished
 *   `outbound_jobs`. The row stays, and so does the message in Sent.
 * - `WEBHOOK_DELIVERY_RETENTION_DAYS` deletes finished webhook attempts.
 * Work still waiting (queued, sending, pending, retrying) is never touched.
 */
export async function runDeliveryRetention(env: CloudflareEnv, now = new Date()): Promise<{ payloads: number; deliveries: number }> {
	const db = getDb(env);
	const result = { payloads: 0, deliveries: 0 };

	const payloadDays = retentionDays(env.OUTBOUND_PAYLOAD_RETENTION_DAYS);
	if (payloadDays) {
		const due = and(
			inArray(outboundJobs.status, ["sent", "failed"]),
			lt(outboundJobs.updatedAt, new Date(now.getTime() - payloadDays * DAY_MS)),
			ne(outboundJobs.payload, EMPTY_PAYLOAD),
		);
		for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
			const rows = await db.select({ id: outboundJobs.id }).from(outboundJobs).where(due).limit(BATCH);
			if (!rows.length) break;
			await db.update(outboundJobs).set({ payload: EMPTY_PAYLOAD }).where(and(inArray(outboundJobs.id, rows.map((row) => row.id)), due));
			result.payloads += rows.length;
		}
	}

	const deliveryDays = retentionDays(env.WEBHOOK_DELIVERY_RETENTION_DAYS);
	if (deliveryDays) {
		const due = and(
			inArray(webhookDeliveries.status, ["delivered", "failed", "exhausted"]),
			lt(webhookDeliveries.createdAt, new Date(now.getTime() - deliveryDays * DAY_MS)),
		);
		for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
			const rows = await db.select({ id: webhookDeliveries.id }).from(webhookDeliveries).where(due).limit(BATCH);
			if (!rows.length) break;
			await db.delete(webhookDeliveries).where(and(inArray(webhookDeliveries.id, rows.map((row) => row.id)), due));
			result.deliveries += rows.length;
		}
	}
	return result;
}
