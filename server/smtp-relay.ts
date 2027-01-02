import { startSmtpRelay } from "./runtime/smtp-relay";

/**
 * `node dist/smtp-relay.mjs`: only the SMTP side of receiving, for a small machine with port 25 open.
 * It has no database, no bucket and no key of any mailbox, just the secret that signs /api/inbound.
 */
function required(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) {
		console.error(`SMTP relay: ${name} is missing`);
		process.exit(1);
	}
	return value;
}

const server = startSmtpRelay({
	url: required("RELAY_URL"),
	secret: required("INBOUND_WEBHOOK_SECRET"),
	domains: required("RELAY_DOMAINS").split(","),
	port: Number(process.env.SMTP_INBOUND_PORT ?? 25),
	host: process.env.SMTP_INBOUND_HOST,
	hostname: process.env.MAIL_HOSTNAME,
	tls: process.env.SMTP_TLS_KEY && process.env.SMTP_TLS_CERT ? { keyPath: process.env.SMTP_TLS_KEY, certPath: process.env.SMTP_TLS_CERT } : null,
});

const shutdown = () => {
	server.close(() => process.exit(0));
	setTimeout(() => process.exit(0), 10_000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
