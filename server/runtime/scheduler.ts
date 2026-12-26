import { runScheduledDatabaseBackup } from "@/lib/backups/runner";
import { runAgentMaintenance } from "@/lib/agent/maintenance";
import { runTrashRetention } from "@/lib/email/trash-retention";
import { runDriveTrashRetention } from "@/lib/drive/retention";
import { runAccountRetention } from "@/lib/accounts/deletion";
import { purgeExpiredAuthRows } from "@/lib/auth/purge";
import { runJmapChangeRetention } from "@/lib/jmap/changes";
import { runFollowUpReminders } from "@/lib/follow-ups/service";
import { runCalendarReminders } from "@/lib/calendar/reminders";
import { sweepImportJobs } from "@/lib/import/jobs";
import { sweepOrphanedRawMail } from "@/lib/email/raw-sweeper";
import { recoverUnprocessedInbound } from "@/lib/email/inbound-recovery";
import { runDeliveryRetention } from "@/lib/email/delivery-retention";
import { recoverOverdueSends } from "@/lib/email/outbound-recovery";
import { recoverOverdueWebhooks } from "@/lib/email/webhook-recovery";
import { collectDeliverySignals } from "@/lib/monitoring/delivery-signals";
import { describeErrorForLog } from "@/lib/email/safe-error";
import { pruneExpiredMessageActionUndoClaims } from "@/lib/messages/actions/claims";

/** Fire the daily 02:00 UTC backup and the recurring maintenance jobs, matching the cron triggers in wrangler.jsonc. */
export function startScheduler(env: CloudflareEnv) {
	let lastRunDay = "";
	// The queue is in memory: mail accepted before a restart or during a database outage is
	// still in the bucket. Pick it up now and every five minutes.
	const recoverInbound = () => {
		recoverUnprocessedInbound(env)
			.catch((error) => {
				console.error("Inbound recovery failed", describeErrorForLog(error));
				return null;
			})
			.then((inbound) => collectDeliverySignals(env, inbound))
			.then((signals) => console.info(JSON.stringify(signals)))
			.catch((error) => console.error("Delivery signals failed", describeErrorForLog(error)));
	};
	const recoverSends = () => {
		recoverOverdueSends(env).catch((error) => console.error("Overdue send recovery failed", describeErrorForLog(error)));
	};
	const recoverWebhooks = () => {
		recoverOverdueWebhooks(env).catch((error) => console.error("Overdue webhook recovery failed", describeErrorForLog(error)));
	};
	recoverInbound();
	recoverSends();
	recoverWebhooks();
	let ticks = 0;
	const timer = setInterval(() => {
		ticks += 1;
		if (ticks % 5 === 0) recoverInbound();
		recoverSends();
		recoverWebhooks();
		runAgentMaintenance(env).catch((error) => console.error("Agent maintenance failed", error));
		runTrashRetention(env).catch((error) => console.error("Trash retention failed", error));
		sweepImportJobs(env).catch((error) => console.error("Import job sweep failed", error));
		pruneExpiredMessageActionUndoClaims(env).catch((error) => console.error("Undo claim prune failed", error));
		const now = new Date();
		runFollowUpReminders(env, now).catch((error) => console.error("Follow-up reminders failed", error));
		runCalendarReminders(env, now).catch((error) => console.error("Calendar reminders failed", error));
		const day = now.toISOString().slice(0, 10);
		if (now.getUTCHours() !== 2 || lastRunDay === day) return;
		lastRunDay = day;
		runScheduledDatabaseBackup(env, now).catch((error) => console.error("Scheduled backup failed", error));
		runDriveTrashRetention(env, now).catch((error) => console.error("Drive trash retention failed", error));
		runAccountRetention(env, now).catch((error) => console.error("Account retention failed", error));
		purgeExpiredAuthRows(env, now).catch((error) => console.error("Expired auth row purge failed", error));
		runJmapChangeRetention(env, now).catch((error) => console.error("JMAP change retention failed", error));
		runDeliveryRetention(env, now).catch((error) => console.error("Delivery retention failed", describeErrorForLog(error)));
		sweepOrphanedRawMail(env, now).catch((error) => console.error("Raw mail sweep failed", error));
	}, 60_000);
	return () => clearInterval(timer);
}
