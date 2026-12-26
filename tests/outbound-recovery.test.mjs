import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Envio agendado ou retido para desfazer cujo horário passou com o serviço fora do ar. A fila do modo
// Node vive na memória, então o reinício perde o temporizador. A rotina envia uma vez só.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-outbound-recovery-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		recovery: join(root, "src/lib/email/outbound-recovery.ts"),
		send: join(root, "src/lib/email/send.ts"),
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
const { recoverOverdueSends } = await load("recovery");
const { processOutboundQueue } = await load("send");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const seconds = (ms) => Math.floor(ms / 1000);
const MINUTE = 60_000;

async function fixture(t, reply = () => new Response(JSON.stringify({ id: "resend-1" }), { status: 200, headers: { "content-type": "application/json" } })) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	sql.exec(`
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('user-a', 'a@cartorio-a.test', 'Usuario A', 'x', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, status, created_at) VALUES ('dom-a', 'user-a', 'cartorio-a.test', 'zone-a', 'resend', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb-a', 'user-a', 'dom-a', 'a', 1);
	`);
	const subjects = [];
	const realFetch = globalThis.fetch;
	const realError = console.error;
	globalThis.fetch = async (url, init = {}) => {
		if (!String(url).endsWith("/emails")) return new Response("{}", { status: 200 });
		const { subject } = JSON.parse(init.body);
		subjects.push(subject);
		return reply(subject);
	};
	console.error = () => {};
	t.after(() => { globalThis.fetch = realFetch; console.error = realError; });
	const now = Date.now();
	const job = (id, dueMs, status = "queued") => {
		sql.prepare("INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, subject, text_body, status, created_at) VALUES (?, 'mb-a', 'user-a', 'outbound', 'a@cartorio-a.test', 'destino@fora.test', ?, 'corpo', 'queued', 1)").run(`msg-${id}`, id);
		sql.prepare("INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, scheduled_at, created_at, updated_at) VALUES (?, 'user-a', ?, ?, ?, ?, 1, 1)")
			.run(id, `msg-${id}`, status, JSON.stringify({ userId: "user-a", mailboxId: "mb-a", from: "a@cartorio-a.test", to: "destino@fora.test", subject: id, text: "corpo" }), seconds(now + dueMs));
	};
	const status = (id) => sql.prepare("SELECT status FROM outbound_jobs WHERE id = ?").get(id)?.status;
	return { env: { DB: database, RESEND_API_KEY: "re_chave_ficticia_da_instalacao" }, sql, subjects, job, status, now: new Date(now) };
}

test("depois de um reinício, o envio agendado que venceu sai uma vez só", async (t) => {
	const f = await fixture(t);
	f.job("vencido", -10 * MINUTE);
	assert.deepEqual(await recoverOverdueSends(f.env, f.now), { processed: 1, failed: 0 });
	assert.equal(f.status("vencido"), "sent");
	assert.deepEqual(await recoverOverdueSends(f.env, f.now), { processed: 0, failed: 0 });
	assert.deepEqual(f.subjects, ["vencido"]);
});

test("rodadas simultâneas e o próprio temporizador da fila não enviam duas vezes", async (t) => {
	const f = await fixture(t);
	f.job("vencido", -10 * MINUTE);
	const timer = { kind: "email.scheduled", jobId: "vencido", messageId: "msg-vencido", scheduledAt: new Date(f.now.getTime() - 10 * MINUTE).toISOString() };
	await Promise.all([recoverOverdueSends(f.env, f.now), recoverOverdueSends(f.env, f.now), processOutboundQueue(f.env, timer)]);
	assert.deepEqual(f.subjects, ["vencido"]);
});

test("envio futuro, recém-vencido, já em andamento ou já enviado não é tocado", async (t) => {
	const f = await fixture(t);
	f.job("futuro", 10 * MINUTE);
	f.job("recente", -20_000);
	f.job("andamento", -10 * MINUTE, "sending");
	f.job("enviado", -10 * MINUTE, "sent");
	assert.deepEqual(await recoverOverdueSends(f.env, f.now), { processed: 0, failed: 0 });
	assert.deepEqual(f.subjects, []);
	assert.equal(f.status("andamento"), "sending", "pode ter saído antes da queda: não se repete");
});

test("a recusa de um envio fica registrada, não se repete e não segura os outros", async (t) => {
	const f = await fixture(t, (subject) => new Response(JSON.stringify(subject === "ruim" ? { message: "recusado" } : { id: "resend-1" }), { status: subject === "ruim" ? 422 : 200, headers: { "content-type": "application/json" } }));
	f.job("ruim", -20 * MINUTE);
	f.job("bom", -10 * MINUTE);
	assert.deepEqual(await recoverOverdueSends(f.env, f.now), { processed: 1, failed: 1 });
	assert.equal(f.status("ruim"), "failed");
	assert.equal(f.status("bom"), "sent");
	await recoverOverdueSends(f.env, f.now);
	assert.deepEqual(f.subjects, ["ruim", "bom"]);
});

test("anexo que não pôde ser lido deixa o envio na fila, e a rodada seguinte envia com ele", async (t) => {
	const f = await fixture(t);
	f.job("com-anexo", -10 * MINUTE);
	f.sql.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES ('anexo', 'msg-com-anexo', 'ato.pdf', 'application/pdf', 3, 'anexos/ato', 1)").run();
	let online = false;
	f.env.BUCKET = { get: async () => { if (!online) throw new Error("bucket fora"); return { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }; } };
	assert.deepEqual(await recoverOverdueSends(f.env, f.now), { processed: 0, failed: 1 });
	assert.equal(f.status("com-anexo"), "queued");
	assert.deepEqual(f.subjects, []);
	online = true;
	assert.deepEqual(await recoverOverdueSends(f.env, f.now), { processed: 1, failed: 0 });
	assert.deepEqual(f.subjects, ["com-anexo"]);
	assert.equal(f.status("com-anexo"), "sent");
});

test("anexos que não carregam não seguram os outros envios e viram falha depois de um dia", async (t) => {
	const f = await fixture(t);
	const attach = f.sql.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES (?, ?, 'ato.pdf', 'application/pdf', 3, ?, 1)");
	for (let index = 0; index < 50; index += 1) {
		f.job(`preso-${index}`, -20 * MINUTE);
		attach.run(`anexo-${index}`, `msg-preso-${index}`, `anexos/${index}`);
	}
	f.job("vencido-ha-um-dia", -25 * 60 * MINUTE);
	attach.run("anexo-antigo", "msg-vencido-ha-um-dia", "anexos/antigo");
	f.job("normal", -10 * MINUTE);
	f.env.BUCKET = { get: async () => { throw new Error("bucket fora"); } };
	await recoverOverdueSends(f.env, f.now);
	assert.deepEqual(f.subjects, []);
	await recoverOverdueSends(f.env, f.now);
	assert.deepEqual(f.subjects, ["normal"]);
	assert.equal(f.status("preso-0"), "queued");
	assert.equal(f.status("vencido-ha-um-dia"), "failed");
	assert.equal(f.sql.prepare("SELECT status FROM messages WHERE id = 'msg-vencido-ha-um-dia'").get().status, "failed");
});
