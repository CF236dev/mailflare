import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Entrada no beta: schema próprio no PostgreSQL, papel sem DDL e sem DELETE, contagens para os alertas e
// conferência da restauração.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-beta-operation-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		signals: join(root, "src/lib/monitoring/delivery-signals.ts"),
		service: join(root, "src/lib/migrations/service.ts"),
		identities: join(root, "src/lib/jmap/handler.ts"),
		keys: join(root, "src/lib/api-keys.ts"),
		database: join(root, "server/runtime/sqlite-database.ts"),
		migrate: join(root, "server/runtime/migrate.ts"),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	splitting: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*", "cloudflare:workers", "postal-mime", "mimetext", "bcryptjs"],
	logLevel: "silent",
});
const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const { collectDeliverySignals } = await load("signals");
const { applyPendingMigrations } = await load("service");
const { handleJmapRequest } = await load("identities");
const { generateApiKey } = await load("keys");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

async function fixture(t) {
	const file = join(outDir, `${crypto.randomUUID()}.sqlite`);
	const database = new SqliteDatabase(file);
	t.after(() => { try { database.db.close(); } catch {} });
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	sql.exec(`
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('user-a', 'a@cartorio-a.test', 'Usuario A', 'x', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, status, created_at) VALUES ('dom-a', 'user-a', 'cartorio-a.test', 'zone-a', 'resend', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb-a', 'user-a', 'dom-a', 'a', 1);
		INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, subject, text_body, status, created_at) VALUES ('msg-a', 'mb-a', 'user-a', 'inbound', 'x@fora.test', 'a@cartorio-a.test', 'Assunto-sigiloso', 'corpo-sigiloso', 'received', 1);
	`);
	return { file, database, sql };
}

test("nenhuma migração do PostgreSQL prende as tabelas ao schema public", () => {
	const directory = join(root, "drizzle/migrations-pg");
	const files = readdirSync(directory).filter((name) => name.endsWith(".sql"));
	assert.ok(files.length > 10);
	for (const name of files) assert.doesNotMatch(readFileSync(join(directory, name), "utf8"), /"?public"?\s*\./, name);
	assert.doesNotMatch(readFileSync(join(root, "src/lib/migrations/bundle-postgres.json"), "utf8"), /\\"public\\"\./);
});

test("com o schema em dia, a subida não pede DDL", async (t) => {
	const { database } = await fixture(t);
	await applyPendingMigrations(database);
	const seen = [];
	const reader = { prepare: (text) => { seen.push(text); return database.prepare(text); }, batch: () => assert.fail("não deveria aplicar nada") };
	const result = await applyPendingMigrations(reader);
	assert.equal(result.ready, true);
	assert.deepEqual(result.applied, []);
	assert.ok(seen.length > 0 && seen.every((text) => text.startsWith("SELECT")), seen.join("\n"));
});

test("contagens dos alertas: só números, e o agendado conta a partir da hora marcada", async (t) => {
	const { database, sql } = await fixture(t);
	const now = new Date("2026-12-26T12:00:00Z");
	const at = (minutes) => now.getTime() / 1000 - minutes * 60;
	const job = (id, status, { created = 600, updated = created, scheduled = null } = {}) =>
		sql.prepare("INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, scheduled_at, created_at, updated_at) VALUES (?, 'user-a', 'msg-a', ?, '{}', ?, ?, ?)").run(id, status, scheduled === null ? null : at(scheduled), at(created), at(updated));
	assert.deepEqual(await collectDeliverySignals({ DB: database }, null, now), { event: "delivery.signals", sendFailed15m: 0, sendFinished60m: 0, sendFailed60m: 0, sendWaiting: 0, sendOldestWaitSeconds: 0, inboundUnprocessed: null });
	job("falhou-agora", "failed", { updated: 5 });
	job("falhou-antes", "failed", { updated: 40 });
	job("falhou-ontem", "failed", { updated: 900 });
	job("saiu", "sent", { updated: 10 });
	job("agendado-futuro", "queued", { scheduled: -120 });
	job("agendado-vencido", "queued", { scheduled: 12 });
	job("em-andamento", "sending", { created: 3 });
	assert.deepEqual(await collectDeliverySignals({ DB: database }, { recovered: 4, failed: 2, skipped: 1 }, now), {
		event: "delivery.signals", sendFailed15m: 1, sendFinished60m: 3, sendFailed60m: 2, sendWaiting: 2, sendOldestWaitSeconds: 720, inboundUnprocessed: 3,
	});
});

test("papel sem DELETE: o envio é confirmado, sai uma vez e o rascunho deixa de ser rascunho", async (t) => {
	const { database, sql } = await fixture(t);
	sql.exec("CREATE TRIGGER sem_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'permission denied for table messages'); END");
	const issued = await generateApiKey();
	sql.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES ('key-a', 'user-a', 'teste', ?, ?, ?, '[\"jmap\"]', 1)").run(issued.prefix, issued.hash, issued.sha256);
	let sends = 0;
	const [realFetch, realError, realInfo] = [globalThis.fetch, console.error, console.info];
	globalThis.fetch = async (url) => { if (String(url).endsWith("/emails")) sends += 1; return Response.json({ id: "resend-1" }); };
	console.error = console.info = () => {};
	t.after(() => { globalThis.fetch = realFetch; console.error = realError; console.info = realInfo; });
	const response = await handleJmapRequest(new Request("https://mail.test/jmap/api", {
		method: "POST",
		headers: { Authorization: `Bearer ${issued.fullKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"], methodCalls: [
			["Email/set", { accountId: "user-a", create: { d: { mailboxIds: { "mb-a~drafts": true }, from: [{ email: "a@cartorio-a.test" }], to: [{ email: "x@fora.test" }], subject: "Envio", bodyValues: { b: { value: "Corpo" } }, textBody: [{ partId: "b", type: "text/plain" }] } } }, "a"],
			["EmailSubmission/set", { accountId: "user-a", create: { s: { emailId: "#d", identityId: "mb-a~a@cartorio-a.test" } } }, "b"],
		] }),
	}), { DB: database, RESEND_API_KEY: "re_chave_ficticia", BUCKET: { put: async () => {}, get: async () => null, head: async () => null, delete: async () => {} } });
	assert.match(await response.text(), /"created":\{"s"/);
	assert.equal(sends, 1);
	assert.deepEqual(sql.prepare("SELECT status FROM messages WHERE subject = 'Envio' ORDER BY status").all().map((row) => row.status), ["sent", "trash"]);
});

test("conferência da restauração: igual passa, linha ou corpo a menos falha, e nada do conteúdo aparece", async (t) => {
	const { file, database, sql } = await fixture(t);
	const run = (...args) => spawnSync(process.execPath, ["scripts/run-ts.mjs", "scripts/restore-check.ts", ...args], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, MAILFLARE_DB_DIALECT: "sqlite" } });
	const url = `file:${file}`;
	const before = run("snapshot", url);
	assert.equal(before.status, 0, before.stderr);
	const saved = join(outDir, "antes.json");
	writeFileSync(saved, before.stdout);
	assert.equal(JSON.parse(before.stdout).counts.messages, 1);
	const same = run("compare", url, saved);
	assert.equal(same.status, 0, same.stdout + same.stderr);
	sql.exec("UPDATE messages SET text_body = 'corpo' WHERE id = 'msg-a'");
	const cut = run("compare", url, saved);
	assert.equal(cut.status, 1);
	assert.match(cut.stdout, /FAIL message msg-a/);
	sql.exec("DELETE FROM messages");
	const missing = run("compare", url, saved);
	assert.equal(missing.status, 1);
	assert.match(missing.stdout, /FAIL messages: 1 before, 0 restored/);
	for (const result of [before, same, cut, missing]) assert.doesNotMatch(result.stdout + result.stderr, /sigiloso|cartorio-a|fora\.test/);
	database.db.close();
});
