import { intakeIncomingMail } from "@/lib/email/intake";
import { inboundAttachmentLimitReasonFromRaw } from "@/lib/email/inbound-attachments";
import { isPublicIpv4 } from "@/lib/spam/domain-utils";
import { getDb } from "@/db";
import { domains } from "@/db/schema";
import { eq } from "drizzle-orm";
import { createInboundSmtpServer, SmtpReply, toArrayBuffer, type InboundSmtpOptions } from "./smtp-server";
import type { Mailer } from "./mailer";

/**
 * Receive mail directly on port 25 (or wherever SMTP_INBOUND_PORT points).
 * One inbound connection per message; each envelope recipient is handed to
 * the same intake the Cloudflare handler uses. Rejected mail gets a 550
 * during DATA, so the sender sees the routing rule's reason.
 */
export function startSmtpListener(env: CloudflareEnv, mailer: Mailer, options: InboundSmtpOptions) {
	return createInboundSmtpServer(options, {
		acceptsDomain: async (hostname) => {
			const [domain] = await getDb(env).select({ id: domains.id }).from(domains).where(eq(domains.hostname, hostname)).limit(1);
			return Boolean(domain);
		},
		inspect: (raw) => inboundAttachmentLimitReasonFromRaw(toArrayBuffer(raw)),
		deliver: async ({ from, recipients, raw, headers, remoteAddress, verdicts }) => {
			const senderIp = isPublicIpv4(remoteAddress) ? remoteAddress : undefined;
			let rejectReason: string | null = null;
			for (const to of recipients) {
				await intakeIncomingMail(
					env,
					{ from, to, raw: toArrayBuffer(raw), headers, senderIp, verdicts },
					{
						reject: (reason) => {
							rejectReason = reason;
						},
						forward: async (destination) => mailer.sendRaw(from, destination, raw),
					},
				);
			}
			if (rejectReason) throw new SmtpReply(550, rejectReason);
		},
	});
}
