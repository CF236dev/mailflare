/**
 * Runs the paths the MailCart uses against PostgreSQL with two roles: the owner applies the schema,
 * the app role only reads and writes data. Tells which paths need more than the app role has.
 * Scratch database only: MAILFLARE_DB_DIALECT=postgres node scripts/run-ts.mjs scripts/pg-role-check.ts <owner url> <app url>
 */
import { eq } from "drizzle-orm";
import { createDb } from "@/db";
import { apiKeys, domains, mailboxes, messages, users } from "@/db/schema";
import { getDatabaseConfig } from "@/db/with-database";
import { openExternalDatabase } from "@/db/external";
import { generateApiKey } from "@/lib/api-keys";
import { recoverUnprocessedInbound } from "@/lib/email/inbound-recovery";
import { isHealthy } from "@/lib/health";
import { handleJmapRequest } from "@/lib/jmap/handler";
import { applyPendingMigrations } from "@/lib/migrations/service";

const [ownerUrl, appUrl] = process.argv.slice(2);
if (!ownerUrl || !appUrl) throw new Error("usage: pg-role-check <owner url> <app url>");
const open = (url: string) => openExternalDatabase(getDatabaseConfig({ DATABASE_URL: url } as never), true);
const owner = open(ownerUrl);
const app = open(appUrl);
const d1 = app as unknown as D1Database;

let failed = 0;
async function check(name: string, run: () => Promise<unknown>) {
	try {
		const result = await run();
		if (result === false) throw new Error("unexpected result");
		console.log(`ok   ${name}`);
	} catch (error) {
		failed += 1;
		const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : error instanceof Error ? error.message : String(error);
		console.log(`FAIL ${name}: ${cause}`);
	}
}

await applyPendingMigrations(owner as unknown as D1Database);
const schema = await d1.prepare("SELECT current_schema() AS name").first<{ name: string }>();
console.log(`app role schema: ${schema?.name}`);
await check("start with the schema applied by another role", async () => (await applyPendingMigrations(d1)).ready);

const db = createDb(d1);
const stamp = Date.now();
const [userId, mailboxId, address] = [`usr_${stamp}`, `mbx_${stamp}`, `me@${stamp}.example.com`];
const issued = await generateApiKey();
await check("create the account rows", async () => {
	await db.insert(users).values({ id: userId, email: address, passwordHash: "x", name: "A" });
	await db.insert(domains).values({ id: `dom_${stamp}`, userId, hostname: `${stamp}.example.com`, zoneId: "z", status: "active", sendingProvider: "resend" } as never);
	await db.insert(mailboxes).values({ id: mailboxId, userId, domainId: `dom_${stamp}`, localPart: "me" });
	await db.insert(apiKeys).values({ id: `key_${stamp}`, userId, name: "check", prefix: issued.prefix, keyHash: issued.hash, keySha256: issued.sha256, scopes: JSON.stringify(["jmap"]) } as never);
});

const realFetch = globalThis.fetch;
let sent = 0;
globalThis.fetch = (async (input: RequestInfo | URL) => {
	if (String(input instanceof Request ? input.url : input).endsWith("/emails")) sent += 1;
	return Response.json({ id: `resend_${stamp}` });
}) as typeof fetch;
const rawKey = `inbound/${stamp}.eml`;
const raw = new TextEncoder().encode(`From: x@y.z\r\nTo: ${address}\r\nSubject: Arrived\r\nMessage-ID: <${stamp}@y.z>\r\n\r\nbody\r\n`);
const env = {
	DB: d1,
	RESEND_API_KEY: "re_check_only",
	OUTBOUND_QUEUE: { send: async () => {} },
	BUCKET: {
		head: async (key: string) => (key === rawKey ? { key, size: raw.byteLength, customMetadata: { from: "x@y.z", to: address } } : null),
		get: async (key: string) => (key === rawKey ? { key, size: raw.byteLength, body: new Response(raw).body, arrayBuffer: async () => raw.slice().buffer } : null),
		list: async () => ({ objects: [{ key: rawKey, uploaded: new Date(0) }], truncated: false }),
		put: async () => null,
		delete: async () => {},
	},
} as unknown as CloudflareEnv;
const jmap = async (methodCalls: unknown[]) => {
	const response = await handleJmapRequest(new Request("https://mail.test/jmap/api", {
		method: "POST",
		headers: { Authorization: `Bearer ${issued.fullKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"], methodCalls }),
	}), env);
	if (!response) throw new Error("not a JMAP path");
	return { status: response.status, text: await response.text() };
};

await check("health", () => isHealthy(env));
await check("receive", async () => {
	await recoverUnprocessedInbound(env);
	return (await db.select().from(messages).where(eq(messages.rawR2Key, rawKey))).length === 1;
});
await check("JMAP read", async () => {
	const { status, text } = await jmap([
		["Email/query", { accountId: userId, filter: { inMailbox: `${mailboxId}~inbox` } }, "q"],
		["Email/get", { accountId: userId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["subject"] }, "g"],
	]);
	return status === 200 && text.includes("Arrived");
});
await check("JMAP send reports what the provider accepted", async () => {
	const { text } = await jmap([
		["Email/set", { accountId: userId, create: { d: { mailboxIds: { [`${mailboxId}~drafts`]: true }, from: [{ email: address }], to: [{ email: "x@y.z" }], subject: "Sent", bodyValues: { b: { value: "Body" } }, textBody: [{ partId: "b", type: "text/plain" }] } } }, "a"],
		["EmailSubmission/set", { accountId: userId, create: { s: { emailId: "#d", identityId: `${mailboxId}~${address}` } } }, "b"],
	]);
	if (sent !== 1 || !text.includes('"created":{"s"')) throw new Error(`provider calls: ${sent}; answer: ${text.slice(-260)}`);
});
await check("the submitted draft is out of Drafts", async () => (await db.select({ id: messages.id }).from(messages).where(eq(messages.status, "draft"))).length === 0);
await check("mark as read", async () => {
	const [row] = await db.select({ id: messages.id }).from(messages).where(eq(messages.rawR2Key, rawKey));
	const { text } = await jmap([["Email/set", { accountId: userId, update: { [row.id]: { "keywords/$seen": true } } }, "a"]]);
	return text.includes('"updated"') && !text.includes('"notUpdated":{"');
});

globalThis.fetch = realFetch;
await createDb(owner as unknown as D1Database).delete(users).where(eq(users.id, userId));
await owner.sqlExecutor.close?.();
await app.sqlExecutor.close?.();
console.log(failed ? `\n${failed} FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
