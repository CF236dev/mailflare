import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { format } from "node:util";
import { build } from "esbuild";

// E-mail aceito e gravado no bucket que a fila em memória não chegou a processar (reinício do
// serviço, banco fora) é entregue pela rotina de recuperação, uma vez só, e só é apagado pela
// varredura depois de 7 dias.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-inbound-recovery-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		recovery: join(root, "src/lib/email/inbound-recovery.ts"),
		inbound: join(root, "src/lib/email/inbound.ts"),
		sweeper: join(root, "src/lib/email/raw-sweeper.ts"),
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
const { recoverUnprocessedInbound } = await load("recovery");
const { sweepOrphanedRawMail } = await load("sweeper");
const { processInboundMessage } = await load("inbound");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NOW = new Date("2026-12-26T12:00:00Z");
const SUBJECT = "Assunto-Recuperado-3391";
const BODY = "Corpo-Sigiloso-9917";
const SENDER = "pessoa@fora-sigilo.test";
const mime = (subject = SUBJECT) => new TextEncoder().encode(`From: ${SENDER}\r\nTo: a@cartorio-a.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@fora-sigilo.test>\r\nDate: Sat, 26 Dec 2026 10:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${BODY}\r\n`);

/** Bucket em memória com o que a rotina usa: list, head, get, put e delete. */
function memoryBucket() {
	const objects = new Map();
	const view = (key, object) => ({ key, size: object.body.byteLength, uploaded: object.uploaded, customMetadata: object.customMetadata ?? {}, httpMetadata: {}, arrayBuffer: async () => object.body.buffer.slice(object.body.byteOffset, object.body.byteOffset + object.body.byteLength), text: async () => new TextDecoder().decode(object.body) });
	return {
		objects,
		seed(key, body, { ageMs, customMetadata }) { objects.set(key, { body, uploaded: new Date(NOW.getTime() - ageMs), customMetadata }); },
		async list({ prefix = "" } = {}) { return { objects: [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, object]) => view(key, object)), truncated: false }; },
		async head(key) { const object = objects.get(key); return object ? view(key, object) : null; },
		async get(key) { const object = objects.get(key); return object ? view(key, object) : null; },
		async put(key, body, options = {}) { objects.set(key, { body: new Uint8Array(body), uploaded: new Date(), customMetadata: options.customMetadata }); },
		async delete(keys) { for (const key of [keys].flat()) objects.delete(key); },
	};
}

async function fixture(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	sql.exec(`
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('user-a', 'a@cartorio-a.test', 'Usuario A', 'x', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('dom-a', 'user-a', 'cartorio-a.test', 'zone-a', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb-a', 'user-a', 'dom-a', 'a', 1);
	`);
	const bucket = memoryBucket();
	const lines = [];
	const methods = ["log", "info", "warn", "error"];
	const real = Object.fromEntries(methods.map((m) => [m, console[m]]));
	for (const m of methods) console[m] = (...args) => void lines.push(format(...args));
	t.after(() => { for (const m of methods) console[m] = real[m]; });
	const stored = () => sql.prepare("SELECT id, subject, raw_r2_key FROM messages WHERE mailbox_id = 'mb-a' ORDER BY subject").all();
	const envelope = { from: SENDER, to: "a@cartorio-a.test" };
	return { env: { DB: database, BUCKET: bucket }, sql, bucket, stored, envelope, log: () => lines.join("\n") };
}

test("depois de um reinício, o e-mail que ficou no bucket é entregue na caixa", async (t) => {
	const f = await fixture(t);
	f.bucket.seed("inbound/aaa.eml", mime(), { ageMs: 10 * MINUTE, customMetadata: f.envelope });
	const result = await recoverUnprocessedInbound(f.env, NOW);
	assert.deepEqual(result, { recovered: 1, failed: 0, skipped: 0 }, f.log());
	const rows = f.stored();
	assert.equal(rows.length, 1, `${f.log()} | bucket: ${[...f.bucket.objects.keys()]}`);
	assert.equal(rows[0].subject, SUBJECT);
	assert.equal(rows[0].raw_r2_key, "inbound/aaa.eml");
	assert.ok(f.bucket.objects.has("inbound/aaa.eml"), "o MIME bruto continua guardado");
});

test("rodar de novo, ou duas vezes ao mesmo tempo, não duplica a mensagem", async (t) => {
	const f = await fixture(t);
	f.bucket.seed("inbound/aaa.eml", mime(), { ageMs: 10 * MINUTE, customMetadata: f.envelope });
	const both = await Promise.all([recoverUnprocessedInbound(f.env, NOW), recoverUnprocessedInbound(f.env, NOW)]);
	assert.equal(both[0].recovered + both[1].recovered, 1, "só uma das duas rodadas simultâneas trabalhou");
	assert.deepEqual(await recoverUnprocessedInbound(f.env, NOW), { recovered: 0, failed: 0, skipped: 0 }, "a mensagem já guardada não é tocada");
	// Item repetido: o mesmo objeto entregue duas vezes ao consumidor, como numa nova tentativa da fila.
	for (let i = 0; i < 2; i++) await processInboundMessage(f.env, { ...f.envelope, rawR2Key: "inbound/aaa.eml" });
	assert.equal(f.stored().length, 1);
});

test("com o banco fora o e-mail fica no bucket, e a rodada seguinte entrega", async (t) => {
	const f = await fixture(t);
	f.bucket.seed("inbound/aaa.eml", mime(), { ageMs: 10 * MINUTE, customMetadata: f.envelope });
	f.sql.exec("CREATE TRIGGER banco_fora BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'banco fora'); END;");
	const down = await recoverUnprocessedInbound(f.env, NOW);
	assert.deepEqual(down, { recovered: 0, failed: 1, skipped: 0 });
	assert.equal(f.stored().length, 0);
	assert.ok(f.bucket.objects.has("inbound/aaa.eml"), "a falha não apaga o e-mail");
	assert.match(f.log(), /Inbound recovery failed for inbound\/aaa\.eml/, "a falha foi registrada com a chave do objeto");
	for (const secret of [BODY, SUBJECT, SENDER, "params:"]) assert.ok(!f.log().includes(secret), `log traz ${secret}`);
	f.sql.exec("DROP TRIGGER banco_fora");
	assert.deepEqual(await recoverUnprocessedInbound(f.env, NOW), { recovered: 1, failed: 0, skipped: 0 });
	assert.equal(f.stored().length, 1);
});

test("objeto recente, ainda no prazo da fila, não é tocado", async (t) => {
	const f = await fixture(t);
	f.bucket.seed("inbound/novo.eml", mime(), { ageMs: 2 * MINUTE, customMetadata: f.envelope });
	assert.deepEqual(await recoverUnprocessedInbound(f.env, NOW), { recovered: 0, failed: 0, skipped: 0 });
	assert.equal(f.stored().length, 0);
});

test("objeto sem remetente e destinatário gravados é pulado e não é apagado", async (t) => {
	const f = await fixture(t);
	f.bucket.seed("inbound/sem.eml", mime(), { ageMs: 10 * MINUTE, customMetadata: {} });
	assert.deepEqual(await recoverUnprocessedInbound(f.env, NOW), { recovered: 0, failed: 0, skipped: 1 });
	assert.ok(f.bucket.objects.has("inbound/sem.eml"));
});

test("a falha de um objeto não impede a entrega dos outros", async (t) => {
	const f = await fixture(t);
	f.bucket.seed("inbound/aaa.eml", mime("Primeiro-1"), { ageMs: 10 * MINUTE, customMetadata: f.envelope });
	f.bucket.seed("inbound/bbb.eml", mime("Segundo-2"), { ageMs: 10 * MINUTE, customMetadata: f.envelope });
	f.sql.exec("CREATE TRIGGER falha_um BEFORE INSERT ON messages WHEN NEW.subject = 'Primeiro-1' BEGIN SELECT RAISE(ABORT, 'falha injetada'); END;");
	assert.deepEqual(await recoverUnprocessedInbound(f.env, NOW), { recovered: 1, failed: 1, skipped: 0 });
	assert.deepEqual(f.stored().map((row) => row.subject), ["Segundo-2"]);
});

test("a varredura só apaga o que ninguém reclamou depois de 7 dias", async (t) => {
	const f = await fixture(t);
	f.bucket.seed("inbound/dois-dias.eml", mime("Dois-dias"), { ageMs: 2 * DAY, customMetadata: {} });
	f.bucket.seed("inbound/seis-dias.eml", mime("Seis-dias"), { ageMs: 6 * DAY + 23 * 60 * MINUTE, customMetadata: {} });
	f.bucket.seed("inbound/oito-dias.eml", mime("Oito-dias"), { ageMs: 8 * DAY, customMetadata: {} });
	assert.equal(await sweepOrphanedRawMail(f.env, NOW), 1);
	assert.deepEqual([...f.bucket.objects.keys()].sort(), ["inbound/dois-dias.eml", "inbound/seis-dias.eml"]);
});
