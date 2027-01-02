import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { domains } from "@/db/schema";
import { inboundAttachmentLimitReasonFromRaw } from "@/lib/email/inbound-attachments";
import { intakeIncomingMail } from "@/lib/email/intake";
import type { Mailer } from "./mailer";
import type { SmtpBackend } from "./smtp-types";

/** The listener inside the server: same database and same bucket. */
export function localSmtpBackend(env: CloudflareEnv, mailer: Mailer): SmtpBackend {
	return {
		async acceptsDomain(hostname) {
			const [domain] = await getDb(env).select({ id: domains.id }).from(domains).where(eq(domains.hostname, hostname)).limit(1);
			return Boolean(domain);
		},
		refuseContent: inboundAttachmentLimitReasonFromRaw,
		async deliver(mail) {
			let rejectReason: string | undefined;
			await intakeIncomingMail(env, mail, {
				reject: (reason) => {
					rejectReason = reason;
				},
				forward: async (destination) => mailer.sendRaw(mail.from, destination, Buffer.from(mail.raw)),
			});
			return { rejectReason };
		},
	};
}
