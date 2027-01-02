import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { intakeIncomingMail } from "@/lib/email/intake";
import { senderHeaders } from "@/lib/email/raw-headers";
import { resolveInboundAddress } from "@/lib/email/routing";
import { parseInboundTrace, signedHeaders } from "@/lib/email/inbound-trace";
import { verifyInboundSignature, verifyInboundSignatureV2 } from "@/lib/email/intake-signature";
import { inboundAttachmentLimitReasonFromRaw } from "@/lib/email/inbound-attachments";

export const dynamic = "force-dynamic";

/**
 * Inbound mail from the Cloudflare email relay Worker (deploy/cloudflare-email-relay) or from
 * our own SMTP receiver (server/smtp-relay.ts), which also sends a signed trace.
 * The body is the raw RFC 5322 message; envelope addresses travel in headers and
 * the request is HMAC-signed with INBOUND_WEBHOOK_SECRET. The response tells the
 * relay whether to reject or forward, since only it can act on the live message.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const secret = env.INBOUND_WEBHOOK_SECRET?.trim();
	if (!secret) return NextResponse.json({ error: "INBOUND_WEBHOOK_SECRET is not configured" }, { status: 503 });

	const raw = await request.arrayBuffer();
	if (raw.byteLength > 25 * 1024 * 1024) return NextResponse.json({ error: "Message exceeds the 25 MiB receiving limit" }, { status: 413 });
	const from = request.headers.get("x-mailflare-from") ?? "";
	const to = request.headers.get("x-mailflare-to") ?? "";
	const signature = request.headers.get("x-mailflare-signature") ?? "";
	const headerMap = request.headers.get("x-mailflare-headers") ?? "{}";
	const timestamp = request.headers.get("x-mailflare-timestamp");
	// Relays that send a timestamp sign the header map too and cannot be replayed; older relays only
	// sign the body, which stays accepted unless INBOUND_REQUIRE_SIGNED_HEADERS is set.
	// Only the SMTP receiver sends the trace. It is part of what is signed, so it cannot be added, changed or removed.
	const trace = request.headers.get("x-mailflare-trace");
	// A bounce has an empty envelope sender. Only the receiver forwards those.
	const valid = (!from && trace === null) || !to
		? false
		: timestamp
			? await verifyInboundSignatureV2(secret, signature, raw, from, to, signedHeaders(headerMap, trace), timestamp)
			: trace === null && env.INBOUND_REQUIRE_SIGNED_HEADERS !== "1" && await verifyInboundSignature(secret, signature, raw, from, to);
	if (!valid) return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
	if (timestamp) {
		const seenKey = `relay-seen/${signature}`;
		if (await env.BUCKET.head(seenKey)) return NextResponse.json({ error: "Replayed request" }, { status: 409 });
		await env.BUCKET.put(seenKey, new Uint8Array(0));
	}
	const attachmentLimitReason = await inboundAttachmentLimitReasonFromRaw(raw);
	if (attachmentLimitReason) return NextResponse.json({ action: "reject", reason: attachmentLimitReason });

	let headers: Record<string, string> = {};
	try {
		headers = JSON.parse(headerMap) as Record<string, string>;
	} catch {
		// The header map is advisory; the raw message is authoritative.
	}

	if (trace !== null) {
		// The receiver is a mail server: an unknown address is refused while the sender is still connected.
		if (!(await resolveInboundAddress(getDb(env), to, from))) return NextResponse.json({ action: "reject", reason: "Address not found" });
		// It cannot send mail, so nothing is reported as forwarded and the message is kept.
		return NextResponse.json(await intakeIncomingMail(env, { from, to, raw, headers: senderHeaders(new Uint8Array(raw)), ...parseInboundTrace(trace) }, { forward: async () => false }));
	}

	let forwardTo: string | null = null;
	let forwardHeaders: Record<string, string> = {};
	const result = await intakeIncomingMail(
		env,
		{ from, to, raw, headers },
		{
			// The relay performs the forward on the live message; report it as done so keep-copy applies.
			forward: async (destination, extra) => {
				forwardTo = destination;
				forwardHeaders = extra;
				return true;
			},
		},
	);
	return NextResponse.json({ ...result, forwardTo, forwardHeaders });
}
