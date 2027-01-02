import type { IntakeInput } from "@/lib/email/intake-types";

/** What the SMTP listener needs from whoever stores the mail. Throwing means "try again later" for the sender. */
export type SmtpBackend = {
	acceptsDomain: (hostname: string) => Promise<boolean>;
	/** Returns why the content is refused, before any recipient is delivered. */
	refuseContent?: (raw: ArrayBuffer) => Promise<string | null>;
	deliver: (mail: IntakeInput) => Promise<{ rejectReason?: string }>;
};
