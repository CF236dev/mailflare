import { signInboundV2 } from "@/lib/email/intake-signature";
import { signedHeaders } from "@/lib/email/inbound-trace";
import type { SmtpBackend } from "./smtp-types";

const DELIVERY_TIMEOUT_MS = 60_000;
/** The server reads the headers from the message itself. */
const HEADER_MAP = "{}";

/** Hands each message to /api/inbound of the Mailflare server. Keeps nothing: until the server confirms, the sender owns the message. */
export function remoteSmtpBackend(options: { url: string; secret: string; domains: string[] }): SmtpBackend {
	const endpoint = `${options.url.replace(/\/+$/, "")}/api/inbound`;
	const accepted = new Set(options.domains.map((domain) => domain.trim().toLowerCase()).filter(Boolean));
	return {
		acceptsDomain: async (hostname) => accepted.has(hostname),
		async deliver({ from, to, raw, senderIp, verdicts }) {
			// An address outside ASCII cannot travel in an HTTP header.
			if (/[^\x21-\x7e]/.test(from + to)) return { rejectReason: "Internationalized addresses are not supported" };
			const trace = JSON.stringify({ senderIp, verdicts });
			const timestamp = String(Math.floor(Date.now() / 1000));
			const response = await fetch(endpoint, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
				headers: {
					"Content-Type": "message/rfc822",
					"X-Mailflare-From": from,
					"X-Mailflare-To": to,
					"X-Mailflare-Headers": HEADER_MAP,
					"X-Mailflare-Trace": trace,
					"X-Mailflare-Timestamp": timestamp,
					"X-Mailflare-Signature": await signInboundV2(options.secret, raw, from, to, signedHeaders(HEADER_MAP, trace), timestamp),
				},
				body: raw,
			});
			if (response.status === 413) return { rejectReason: "Message exceeds size limit" };
			if (!response.ok) throw new Error(`Mailflare answered ${response.status}`);
			const decision = (await response.json()) as { action?: string; reason?: string };
			if (decision.action === "reject") return { rejectReason: decision.reason ?? "Message rejected" };
			if (decision.action !== "store") throw new Error("Mailflare did not store the message");
			// For the alerts: one line per delivery, without addresses.
			console.log(JSON.stringify({ event: "smtp.receive", status: "stored", bytes: raw.byteLength }));
			return {};
		},
	};
}
