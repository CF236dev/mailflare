import { readFileSync } from "node:fs";
import { SMTPServer } from "smtp-server";
import type { SMTPServerSession } from "smtp-server";
import { verifySmtpAuthentication } from "./smtp-auth";
import type { ProviderVerdicts } from "@/lib/spam/types";

const MAX_CLIENTS = 100;
const MAX_CONNECTIONS_PER_IP = 10;
const MAX_RECIPIENTS = 50;
const SOCKET_TIMEOUT_MS = 60_000;

/** Headers a sender can write but only the receiving side may vouch for. */
const UNTRUSTED_HEADERS = ["authentication-results", "received-spf", "arc-authentication-results", "received"];

export type InboundSmtpOptions = { port: number; host?: string; maxSize: number; hostname?: string; tls: { keyPath: string; certPath: string } | null };

export type InboundSmtpMessage = {
	from: string;
	recipients: string[];
	raw: Buffer;
	headers: Record<string, string>;
	remoteAddress: string;
	verdicts: ProviderVerdicts | undefined;
};

/** Thrown by a handler to answer with a given SMTP code; anything else is a temporary failure. */
export class SmtpReply extends Error {
	constructor(readonly responseCode: number, message: string) {
		super(message);
	}
}

/**
 * The SMTP side of receiving mail, without saying where it goes: the full server hands each message
 * to the intake (smtp.ts), the relay posts it to another Mailflare (smtp-relay.ts).
 */
export function createInboundSmtpServer(
	options: InboundSmtpOptions,
	handlers: {
		acceptsDomain: (hostname: string) => Promise<boolean>;
		/** Runs before SPF, DKIM and DMARC are checked; a reason refuses the message with 552. */
		inspect?: (raw: Buffer) => Promise<string | null>;
		deliver: (message: InboundSmtpMessage) => Promise<void>;
	},
) {
	// STARTTLS is only offered with a real certificate; smtp-server's built-in
	// one has a public private key, and advertising it would mislead senders.
	const connectionsByIp = new Map<string, number>();
	// Only sessions that were admitted are counted, so rejected ones cannot decrement on close.
	const admittedSessions = new Set<string>();
	const server = new SMTPServer({
		maxClients: MAX_CLIENTS,
		socketTimeout: SOCKET_TIMEOUT_MS,
		onConnect(session, callback) {
			const ip = session.remoteAddress;
			const count = (connectionsByIp.get(ip) ?? 0) + 1;
			// maxClients in smtp-server admits one connection past the limit, so enforce it here too.
			if (count > MAX_CONNECTIONS_PER_IP || admittedSessions.size >= MAX_CLIENTS) {
				callback(Object.assign(new Error("Too many connections"), { responseCode: 421 }));
				return;
			}
			admittedSessions.add(session.id);
			connectionsByIp.set(ip, count);
			callback();
		},
		onClose(session) {
			if (!admittedSessions.delete(session.id)) return;
			const ip = session.remoteAddress;
			const count = (connectionsByIp.get(ip) ?? 1) - 1;
			if (count <= 0) connectionsByIp.delete(ip);
			else connectionsByIp.set(ip, count);
		},
		onRcptTo(address, session, callback) {
			if (session.envelope.rcptTo.length >= MAX_RECIPIENTS) {
				callback(Object.assign(new Error("Too many recipients"), { responseCode: 452 }));
				return;
			}
			// Refuse unknown domains before DATA so nothing is buffered for mail we would drop anyway.
			const hostname = address.address.slice(address.address.lastIndexOf("@") + 1).toLowerCase();
			handlers.acceptsDomain(hostname).then(
				(accepted) => callback(accepted ? undefined : new SmtpReply(550, "Relay access denied")),
				(error) => {
					console.error("SMTP recipient lookup failed", error);
					callback(Object.assign(new Error("Temporary failure, try again later"), { responseCode: 451 }));
				},
			);
		},
		name: options.hostname,
		authOptional: true,
		disabledCommands: options.tls ? ["AUTH"] : ["AUTH", "STARTTLS"],
		...(options.tls ? { key: readFileSync(options.tls.keyPath), cert: readFileSync(options.tls.certPath) } : {}),
		size: options.maxSize,
		banner: "Mailflare",
		onData(stream, session: SMTPServerSession, callback) {
			const chunks: Buffer[] = [];
			let received = 0;
			stream.on("data", (chunk: Buffer) => {
				// Stop buffering once over the limit; the 552 is sent when the stream ends.
				received += chunk.length;
				if (received <= options.maxSize) chunks.push(chunk);
				else chunks.length = 0;
			});
			stream.on("end", async () => {
				if (stream.sizeExceeded) {
					const error = Object.assign(new Error("Message exceeds size limit"), { responseCode: 552 });
					callback(error);
					return;
				}
				const raw = Buffer.concat(chunks);
				try {
					const refused = await handlers.inspect?.(raw);
					if (refused) throw new SmtpReply(552, refused);
					const from = session.envelope.mailFrom ? session.envelope.mailFrom.address : "";
					const headers = parseHeaders(raw);
					// No SPF/DKIM/DMARC verification happens here, so anything the sender wrote is untrusted.
					for (const name of UNTRUSTED_HEADERS) delete headers[name];
					const verdicts = await verifySmtpAuthentication(raw, {
						ip: session.remoteAddress,
						helo: session.hostNameAppearsAs,
						sender: from,
						mta: options.hostname,
					});
					await handlers.deliver({ from, recipients: session.envelope.rcptTo.map((recipient) => recipient.address), raw, headers, remoteAddress: session.remoteAddress, verdicts });
				} catch (error) {
					if (error instanceof SmtpReply) return callback(error);
					console.error("SMTP delivery failed", error);
					return callback(new SmtpReply(451, "Temporary failure, try again later"));
				}
				callback();
			});
		},
	});
	server.on("error", (error) => console.error("SMTP listener error", error));
	server.listen(options.port, options.host ?? "0.0.0.0", () => {
		console.log(`SMTP inbound listening on ${options.host ?? "0.0.0.0"}:${options.port}`);
	});
	return server;
}

/** Header map in the shape the Worker handler provides: lower-cased names, folded lines joined. */
export function parseHeaders(raw: Buffer): Record<string, string> {
	const text = new TextDecoder("latin1").decode(raw.subarray(0, Math.min(raw.length, 256 * 1024)));
	const end = text.search(/\r?\n\r?\n/);
	const block = (end >= 0 ? text.slice(0, end) : text).replace(/\r?\n[ \t]+/g, " ");
	const headers: Record<string, string> = {};
	for (const line of block.split(/\r?\n/)) {
		const index = line.indexOf(":");
		if (index <= 0) continue;
		const name = line.slice(0, index).trim().toLowerCase();
		if (!(name in headers)) headers[name] = line.slice(index + 1).trim();
	}
	return headers;
}

export function toArrayBuffer(buffer: Buffer): ArrayBuffer {
	return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}
