import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSmtpListener } from "./runtime/smtp";
import { remoteSmtpBackend } from "./runtime/smtp-remote";

/**
 * Port 25 for a server that cannot open it (Cloud Run): takes the SMTP connection, checks SPF, DKIM and DMARC, and posts
 * each message, signed, to /api/inbound. No database, no bucket and no mail on disk: if the server does not confirm, the
 * sender gets a temporary failure and tries again.
 *
 *   MAILFLARE_URL                    https address of the server
 *   SMTP_RELAY_DOMAINS               domains accepted, separated by commas
 *   MAIL_HOSTNAME                    name in the MX record
 *   INBOUND_WEBHOOK_SECRET           the server's own value, or
 *   INBOUND_WEBHOOK_SECRET_RESOURCE  projects/<project>/secrets/<name>/versions/latest, read with the machine's identity
 *   SMTP_INBOUND_PORT                2525 by default
 *   SMTP_TLS_KEY, SMTP_TLS_CERT      certificate files. Without them a self-signed one is made at each start
 */
function required(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`Set ${name}.`);
	return value;
}

async function readSecret(): Promise<string> {
	const resource = process.env.INBOUND_WEBHOOK_SECRET_RESOURCE?.trim();
	if (!resource) return required("INBOUND_WEBHOOK_SECRET");
	if (!/^projects\/[\w-]+\/secrets\/[\w-]+\/versions\/\w+$/.test(resource)) throw new Error("INBOUND_WEBHOOK_SECRET_RESOURCE is not a secret version.");
	const json = async (url: string, headers: Record<string, string>) => {
		const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
		if (!response.ok) throw new Error(`Reading the secret failed with ${response.status}.`);
		return response.json();
	};
	const metadata = process.env.GCE_METADATA_HOST ?? "metadata.google.internal";
	const { access_token: token } = (await json(`http://${metadata}/computeMetadata/v1/instance/service-accounts/default/token`, { "Metadata-Flavor": "Google" })) as { access_token: string };
	const { payload } = (await json(`https://secretmanager.googleapis.com/v1/${resource}:access`, { Authorization: `Bearer ${token}` })) as { payload: { data: string } };
	return Buffer.from(payload.data, "base64").toString("utf8").trim();
}

/** Mail servers do not validate the certificate of an MX unless the domain publishes MTA-STS or DANE, so this one still encrypts the connection. */
function certificate(hostname: string) {
	const keyPath = process.env.SMTP_TLS_KEY;
	const certPath = process.env.SMTP_TLS_CERT;
	if (keyPath && certPath) return { keyPath, certPath };
	const dir = mkdtempSync(join(tmpdir(), "mailflare-tls-"));
	const generated = { keyPath: join(dir, "key.pem"), certPath: join(dir, "cert.pem") };
	execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "825", "-subj", `/CN=${hostname}`, "-addext", `subjectAltName=DNS:${hostname}`, "-keyout", generated.keyPath, "-out", generated.certPath], { stdio: "ignore" });
	return generated;
}

async function main() {
	const url = required("MAILFLARE_URL");
	if (!url.startsWith("https://") && process.env.NODE_ENV === "production") throw new Error("MAILFLARE_URL must be https.");
	const hostname = required("MAIL_HOSTNAME");
	if (!/^[a-z0-9.-]+$/i.test(hostname)) throw new Error("MAIL_HOSTNAME is not a host name.");
	const domains = required("SMTP_RELAY_DOMAINS").split(",");
	const server = startSmtpListener(remoteSmtpBackend({ url, secret: await readSecret(), domains }), {
		port: Number(process.env.SMTP_INBOUND_PORT ?? 2525),
		host: process.env.SMTP_INBOUND_HOST,
		maxSize: 25 * 1024 * 1024,
		hostname,
		tls: certificate(hostname),
	});
	const stop = () => {
		server.close(() => process.exit(0));
		setTimeout(() => process.exit(0), 10_000).unref();
	};
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
}

main().catch((error) => {
	console.error("SMTP receiver failed to start", error);
	process.exit(1);
});
