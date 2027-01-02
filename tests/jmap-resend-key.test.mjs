import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// The caller of EmailSubmission/set may bring its own Resend key in the
// X-Mailflare-Resend-Key header. It is used for that delivery only: these tests
// send through the real JMAP handler and look for the key everywhere it must not be.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-jmap-resend-key-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		processor: join(root, "src/lib/jmap/processor.ts"),
		send: join(root, "src/lib/email/send.ts"),
		provider: join(root, "src/lib/email/outbound-provider.ts"),
		database: join(root, "server/runtime/sqlite-database.ts"),
		migrate: join(root, "server/runtime/migrate.ts"),
		dbIndex: join(root, "src/db/index.ts"),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	splitting: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*", "cloudflare:workers", "postal-mime", "mimetext"],
	logLevel: "silent",
});

const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const { processRequest } = await load("processor");
const { sendEmail } = await load("send");
const { getOutboundProviderConfig } = await load("provider");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");
const { getDb } = await load("dbIndex");

const CALLER_KEY = "re_chave_ficticia_do_chamador_123";
const INSTALL_KEY = "re_chave_ficticia_da_instalacao_456";

async function createContext(t, { provider = "resend", resendKey } = {}) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', 'admin', 0)").run();
	database.db.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', ?, 0)").run(provider);
	database.db.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', 0)").run();
	const objects = new Map();
	const env = {
		DB: database,
		RESEND_API_KEY: INSTALL_KEY,
		BUCKET: {
			put: async (key, value) => { objects.set(key, value); },
			get: async (key) => objects.has(key) ? { body: objects.get(key), size: objects.get(key).byteLength, arrayBuffer: async () => objects.get(key) } : null,
			head: async () => null,
			delete: async (key) => { objects.delete(key); },
		},
	};
	const user = { id: "u1", email: "kevin@example.com", role: "admin" };
	env.OBJECTS = objects;
	const ctx = { env, db: getDb(env), auth: { userId: "u1", email: user.email, scopes: ["jmap"], mailboxIds: null, user }, accountId: "u1", origin: "http://test", createdIds: {} };
	if (resendKey) ctx.resendKey = resendKey;
	return ctx;
}

/** Replaces fetch and console for one test and records everything they saw. */
function capture(t) {
	const calls = [];
	const logs = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		const headers = Object.fromEntries(new Headers(init.headers ?? {}).entries());
		calls.push({ url: String(url), headers, body: typeof init.body === "string" ? init.body : "" });
		return new Response(JSON.stringify({ id: "resend-id-1" }), { status: 200, headers: { "content-type": "application/json" } });
	};
	const real = {};
	for (const level of ["log", "info", "warn", "error", "debug"]) {
		real[level] = console[level];
		console[level] = (...args) => { logs.push(args.map((arg) => arg instanceof Error ? `${arg.message} ${arg.stack}` : typeof arg === "string" ? arg : JSON.stringify(arg)).join(" ")); };
	}
	t.after(() => {
		globalThis.fetch = realFetch;
		Object.assign(console, real);
	});
	return { calls, logs };
}

async function submit(ctx) {
	return processRequest(ctx, {
		using: [],
		methodCalls: [
			["Email/set", { create: { d1: { mailboxIds: { "mb1~drafts": true }, from: [{ email: "kevin@example.com" }], to: [{ email: "ana@example.org" }], subject: "Oi", bodyValues: { b: { value: "Corpo" } }, textBody: [{ partId: "b", type: "text/plain" }] } } }, "a"],
			["EmailSubmission/set", { create: { s1: { emailId: "#d1", identityId: "mb1~kevin@example.com" } } }, "b"],
		],
	});
}

function sendCalls(calls) {
	return calls.filter((call) => /\/emails(\?|$)/.test(call.url));
}

function everyStoredText(ctx) {
	const db = ctx.env.DB.db;
	const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'messages_fts%'").all();
	return tables.map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())).join("\n");
}

test("the caller's key is the one that reaches Resend, and it is neither stored nor logged", async (t) => {
	const ctx = await createContext(t, { resendKey: CALLER_KEY });
	const seen = capture(t);
	const response = await submit(ctx);
	const submission = response.methodResponses.find(([name]) => name === "EmailSubmission/set")?.[1];
	assert.ok(submission?.created?.s1, JSON.stringify(response.methodResponses));
	const sends = sendCalls(seen.calls);
	assert.equal(sends.length, 1, JSON.stringify(seen.calls.map((call) => call.url)));
	assert.equal(sends[0].headers.authorization, `Bearer ${CALLER_KEY}`);
	// Sanity: the places searched below are real. The job row exists and the recipient is in it.
	const stored = everyStoredText(ctx);
	assert.match(stored, /ana@example\.org/, "the stored rows were read");
	assert.equal(ctx.env.DB.db.prepare("SELECT count(*) AS n FROM outbound_jobs").get().n, 1);
	assert.ok(!stored.includes(CALLER_KEY), "the key is in no table");
	assert.ok(!JSON.stringify(response).includes(CALLER_KEY), "the key is not in the JMAP response");
	console.log("sanidade-do-captador");
	assert.ok(seen.logs.includes("sanidade-do-captador"), "console output was captured");
	assert.ok(!seen.logs.join("\n").includes(CALLER_KEY), "the key is in no log line");
	for (const call of seen.calls) assert.ok(!call.body.includes(CALLER_KEY) && !call.url.includes(CALLER_KEY), "the key travels only in Authorization");
});

test("a failed send does not leak the caller's key into the error, the rows or the logs", async (t) => {
	const ctx = await createContext(t, { resendKey: CALLER_KEY });
	const seen = capture(t);
	globalThis.fetch = async () => new Response(JSON.stringify({ message: "API key is invalid" }), { status: 401, headers: { "content-type": "application/json" } });
	const response = await submit(ctx);
	const submission = response.methodResponses.find(([name]) => name === "EmailSubmission/set")?.[1];
	assert.ok(submission?.notCreated?.s1, JSON.stringify(response.methodResponses));
	assert.equal(submission.notCreated.s1.type, "forbidden", "the send itself failed, not the request");
	assert.ok(!JSON.stringify(response).includes(CALLER_KEY));
	assert.ok(!everyStoredText(ctx).includes(CALLER_KEY));
	assert.ok(!seen.logs.join("\n").includes(CALLER_KEY));
});

test("without the header the installation key is used", async (t) => {
	const ctx = await createContext(t);
	const seen = capture(t);
	const response = await submit(ctx);
	assert.ok(response.methodResponses.find(([name]) => name === "EmailSubmission/set")?.[1]?.created?.s1, JSON.stringify(response.methodResponses));
	assert.equal(sendCalls(seen.calls)[0].headers.authorization, `Bearer ${INSTALL_KEY}`);
});

test("the caller's key is ignored when the domain does not send through Resend", async (t) => {
	const ctx = await createContext(t, { provider: "cloudflare" });
	assert.deepEqual(await getOutboundProviderConfig(ctx.env, "kevin@example.com", { resendKey: CALLER_KEY }), { provider: "cloudflare" });
	const resend = await createContext(t);
	assert.equal((await getOutboundProviderConfig(resend.env, "kevin@example.com", { resendKey: CALLER_KEY })).apiKey, CALLER_KEY);
	assert.equal((await getOutboundProviderConfig(resend.env, "kevin@example.com", { resendKey: "  " })).apiKey, INSTALL_KEY);
});

test("a scheduled or held send with a caller's key is refused before anything is stored", async (t) => {
	const ctx = await createContext(t);
	const base = { userId: "u1", from: "kevin@example.com", to: "ana@example.org", subject: "Oi", text: "Corpo", mailboxId: "mb1" };
	const later = new Date(Date.now() + 3_600_000).toISOString();
	await assert.rejects(sendEmail(ctx.env, { ...base, scheduledAt: later }, { resendKey: CALLER_KEY }), /cannot be scheduled or held/);
	await assert.rejects(sendEmail(ctx.env, { ...base, undoSend: true }, { resendKey: CALLER_KEY }), /cannot be scheduled or held/);
	assert.equal(ctx.env.DB.db.prepare("SELECT count(*) AS n FROM outbound_jobs").get().n, 0);
	assert.equal(ctx.env.DB.db.prepare("SELECT count(*) AS n FROM messages").get().n, 0);
});

// A marca da resposta automática: sem ela, duas caixas de férias respondem uma à outra sem parar.
const MARKS = { "header:Auto-Submitted:asText": "auto-replied", "header:Precedence:asText": "bulk", "header:X-Auto-Response-Suppress:asText": "All" };
const createMarked = (ctx, extra) => processRequest(ctx, { using: [], methodCalls: [["Email/set", { create: { d1: { mailboxIds: { "mb1~drafts": true }, from: [{ email: "kevin@example.com" }], to: [{ email: "ana@example.org" }], subject: "Ausente", bodyValues: { b: { value: "Volto dia 10" } }, textBody: [{ partId: "b", type: "text/plain" }], ...extra } } }, "a"]] });
const submitDraft = (ctx, id) => processRequest(ctx, { using: [], methodCalls: [["EmailSubmission/set", { create: { s1: { emailId: id, identityId: "mb1~kevin@example.com" } } }, "b"]] });
const draftCount = (ctx) => ctx.env.DB.db.prepare("SELECT count(*) AS n FROM messages").get().n;

test("a marca de resposta automática gravada no rascunho chega ao Resend", async (t) => {
	const ctx = await createContext(t, { resendKey: CALLER_KEY });
	const seen = capture(t);
	const draft = (await createMarked(ctx, MARKS)).methodResponses[0][1].created.d1;
	const sent = (await submitDraft(ctx, draft.id)).methodResponses[0][1];
	assert.ok(sent.created.s1, JSON.stringify(sent));
	const { headers } = JSON.parse(sendCalls(seen.calls)[0].body);
	assert.equal(headers["Auto-Submitted"], "auto-replied");
	assert.equal(headers.Precedence, "bulk");
	assert.equal(headers["X-Auto-Response-Suppress"], "All");
});

test("o rascunho cuja marca não pode ser lida não sai", async (t) => {
	const ctx = await createContext(t);
	const seen = capture(t);
	const draft = (await createMarked(ctx, MARKS)).methodResponses[0][1].created.d1;
	ctx.env.OBJECTS.clear();
	const sent = (await submitDraft(ctx, draft.id)).methodResponses[0][1];
	assert.ok(sent.notCreated.s1, JSON.stringify(sent));
	assert.equal(sendCalls(seen.calls).length, 0);
});

test("a falha ao gravar a marca recusa o rascunho e não deixa linha", async (t) => {
	const ctx = await createContext(t);
	capture(t);
	ctx.env.BUCKET.put = async () => { throw new Error("fora do ar"); };
	const result = (await createMarked(ctx, MARKS)).methodResponses[0][1];
	assert.equal(result.notCreated.d1.type, "serverFail");
	assert.equal(draftCount(ctx), 0);
});

test("outro cabeçalho, outra forma ou quebra de linha é recusado, nunca ignorado", async (t) => {
	const ctx = await createContext(t);
	for (const extra of [
		{ "header:Bcc:asText": "x@example.org" },
		{ "header:Auto-Submitted": "auto-replied" },
		{ "header:Auto-Submitted:asText": "auto-replied\r\nBcc: x@example.org" },
		{ "header:Auto-Submitted:asText": "auto-replied\n" },
		{ "header:Precedence:asText": "" },
		{ "header:Precedence:asText": null },
		{ "header:Precedence:asText": "a".repeat(201) },
	]) {
		const result = (await createMarked(ctx, extra)).methodResponses[0][1];
		assert.equal(result.notCreated.d1?.type, "invalidProperties", JSON.stringify(extra));
		assert.deepEqual(result.notCreated.d1.properties, Object.keys(extra));
	}
	assert.equal(draftCount(ctx), 0);
});
