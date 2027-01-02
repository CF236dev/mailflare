import { signInboundV2 } from "@/lib/email/intake-signature";
import type { ProviderVerdicts } from "@/lib/spam/types";
import { createInboundSmtpServer, SmtpReply, toArrayBuffer, type InboundSmtpOptions } from "./smtp-server";

/** /api/inbound takes 25 MiB, so a larger message is refused before it is buffered. */
export const RELAY_MAX_SIZE = 25 * 1024 * 1024;
const POST_TIMEOUT_MS = 60_000;
/** Header values travel inside one HTTP header, which Node caps at 16 KiB in total. */
const MAX_HEADER_MAP = 8 * 1024;
const RELAYED_HEADERS = ["message-id", "subject", "from", "to", "date", "reply-to", "list-id", "list-unsubscribe", "precedence", "auto-submitted", "x-mailflare-forwarded"];

type Decision = { action?: string; reason?: string; forwardTo?: string | null };

/**
 * Receive on port 25 and hand every message to a Mailflare that runs where port 25 is closed (Cloud Run).
 * Nothing is stored here: the sender only gets a 250 after the server kept the message, and any
 * failure answers 451 so the sender tries again.
 */
export function startSmtpRelay(
	options: Omit<InboundSmtpOptions, "maxSize"> & { url: string; secret: string; domains: string[]; maxSize?: number; fetch?: typeof fetch },
) {
	const accepted = new Set(options.domains.map((domain) => domain.trim().toLowerCase()).filter(Boolean));
	if (!accepted.size) throw new Error("The SMTP relay needs at least one domain");
	if (!options.secret) throw new Error("The SMTP relay needs INBOUND_WEBHOOK_SECRET");
	const endpoint = new URL("/api/inbound", options.url);
	const local = ["127.0.0.1", "localhost"].includes(endpoint.hostname);
	if (endpoint.protocol !== "https:" && !local) throw new Error("The SMTP relay only posts over https");
	const post = options.fetch ?? fetch;

	return createInboundSmtpServer({ ...options, maxSize: Math.min(options.maxSize ?? RELAY_MAX_SIZE, RELAY_MAX_SIZE) }, {
		acceptsDomain: async (hostname) => accepted.has(hostname),
		deliver: async ({ from, recipients, raw, headers, verdicts }) => {
			const body = toArrayBuffer(raw);
			const headerMap = relayHeaderMap(headers, verdicts);
			let rejectReason: string | null = null;
			for (const to of recipients) {
				const timestamp = String(Math.floor(Date.now() / 1000));
				const response = await post(endpoint, {
					method: "POST",
					redirect: "error",
					signal: AbortSignal.timeout(POST_TIMEOUT_MS),
					headers: {
						"Content-Type": "message/rfc822",
						"X-Mailflare-From": from,
						"X-Mailflare-To": to,
						"X-Mailflare-Headers": headerMap,
						"X-Mailflare-Timestamp": timestamp,
						"X-Mailflare-Signature": await signInboundV2(options.secret, body, from, to, headerMap, timestamp),
					},
					body,
				});
				if (response.status === 413) throw new SmtpReply(552, "Message exceeds size limit");
				if (!response.ok) throw new Error(`Mailflare answered ${response.status}`);
				const decision = (await response.json()) as Decision;
				if (decision.action === "reject") rejectReason = decision.reason ?? "Message rejected";
				// Port 25 out is closed on the relay, so a forwarding rule cannot be honoured here. The copy is kept.
				else if (decision.forwardTo) console.error("SMTP relay cannot forward; the message was kept in the mailbox");
			}
			if (rejectReason) throw new SmtpReply(550, rejectReason);
		},
	});
}

/**
 * The header map the server reads for routing and spam checks; the raw message stays authoritative.
 * SPF, DKIM and DMARC were verified here. The server only believes the authserv-id of its relay
 * (src/lib/spam/analyzers/authentication.ts), and the sender's own lines were already dropped.
 */
export function relayHeaderMap(headers: Record<string, string>, verdicts: ProviderVerdicts | undefined): string {
	const map: Record<string, string> = {};
	for (const name of RELAYED_HEADERS) if (headers[name]) map[name] = toAscii(headers[name]).slice(0, 600);
	const results = (["spf", "dkim", "dmarc"] as const).flatMap((method) => {
		const result = verdicts?.[method];
		return result ? [`${method}=${result.toLowerCase()}`] : [];
	});
	if (results.length) map["authentication-results"] = `mx.cloudflare.net; ${results.join(" ")}`;
	const json = JSON.stringify(map);
	return json.length <= MAX_HEADER_MAP ? json : JSON.stringify({ ...(map["authentication-results"] ? { "authentication-results": map["authentication-results"] } : {}) });
}

/** An HTTP header only carries printable ASCII; the real text is in the raw message. */
function toAscii(value: string): string {
	return value.replace(/[^\x20-\x7e]/g, "?");
}
