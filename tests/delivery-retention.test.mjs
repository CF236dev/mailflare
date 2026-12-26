import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Limpeza da cópia do corpo nos envios e das tentativas de webhook. Nasce desligada e nunca toca
// o que ainda espera entrega nem a mensagem em Enviados.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-delivery-retention-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		retention: join(root, "src/lib/email/delivery-retention.ts"),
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
const { retentionDays, runDeliveryRetention } = await load("retention");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const NOW = new Date("2026-12-26T02:00:00Z");
const daysAgo = (days) => Math.floor(NOW.getTime() / 1000) - days * 86_400;

async function fixture(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	sql.exec(`
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('user-a', 'a@cartorio-a.test', 'Usuario A', 'x', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('dom-a', 'user-a', 'cartorio-a.test', 'zone-a', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb-a', 'user-a', 'dom-a', 'a', 1);
		INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, subject, text_body, status, created_at) VALUES ('msg-a', 'mb-a', 'user-a', 'outbound', 'a@cartorio-a.test', 'x@fora.test', 'Assunto', 'corpo-guardado', 'sent', 1);
		INSERT INTO webhooks (id, user_id, url, secret, events, created_at) VALUES ('hook-a', 'user-a', 'https://destino.test', 'x', '[]', 1);
	`);
	const job = (id, status, days) => sql.prepare("INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, created_at, updated_at) VALUES (?, 'user-a', 'msg-a', ?, '{\"text\":\"corpo\"}', ?, ?)").run(id, status, daysAgo(days), daysAgo(days));
	const delivery = (id, status, days) => sql.prepare("INSERT INTO webhook_deliveries (id, webhook_id, event_type, payload, status, attempts, created_at) VALUES (?, 'hook-a', 'message.outbound', '{}', ?, 1, ?)").run(id, status, daysAgo(days));
	return {
		env: { DB: database }, sql, job, delivery,
		emptied: () => sql.prepare("SELECT id FROM outbound_jobs WHERE payload = '{}' ORDER BY id").all().map((row) => row.id),
		jobs: () => sql.prepare("SELECT count(*) AS n FROM outbound_jobs").get().n,
		deliveries: () => sql.prepare("SELECT id FROM webhook_deliveries ORDER BY id").all().map((row) => row.id),
	};
}

test("sem as variáveis, ou com valor inválido, nada muda", async (t) => {
	const f = await fixture(t);
	f.job("velho", "sent", 4000);
	f.delivery("velha", "delivered", 4000);
	for (const value of [undefined, "", "0", "-1", "30d", "1.5", "nunca"]) {
		assert.equal(retentionDays(value), null, `valor ${value}`);
		assert.deepEqual(await runDeliveryRetention({ ...f.env, OUTBOUND_PAYLOAD_RETENTION_DAYS: value, WEBHOOK_DELIVERY_RETENTION_DAYS: value }, NOW), { payloads: 0, deliveries: 0 });
	}
	assert.deepEqual(f.emptied(), []);
	assert.deepEqual(f.deliveries(), ["velha"]);
});

test("esvazia só a cópia dos envios terminados fora do prazo, e a mensagem em Enviados fica inteira", async (t) => {
	const f = await fixture(t);
	f.job("enviado-31", "sent", 31);
	f.job("falho-31", "failed", 31);
	f.job("enviado-29", "sent", 29);
	f.job("fila-400", "queued", 400);
	f.job("andamento-400", "sending", 400);
	const env = { ...f.env, OUTBOUND_PAYLOAD_RETENTION_DAYS: "30" };
	assert.deepEqual(await runDeliveryRetention(env, NOW), { payloads: 2, deliveries: 0 });
	assert.deepEqual(f.emptied(), ["enviado-31", "falho-31"]);
	assert.equal(f.jobs(), 5, "nenhuma linha some");
	assert.equal(f.sql.prepare("SELECT text_body FROM messages WHERE id = 'msg-a'").get().text_body, "corpo-guardado");
	assert.deepEqual(await runDeliveryRetention(env, NOW), { payloads: 0, deliveries: 0 }, "a segunda rodada não repete");
});

test("apaga só as tentativas de webhook terminadas fora do prazo, em mais de um lote", async (t) => {
	const f = await fixture(t);
	for (let i = 0; i < 120; i++) f.delivery(`velha-${i}`, ["delivered", "failed", "exhausted"][i % 3], 91);
	f.delivery("nova", "delivered", 89);
	f.delivery("pendente", "pending", 400);
	f.delivery("repetindo", "retrying", 400);
	assert.deepEqual(await runDeliveryRetention({ ...f.env, WEBHOOK_DELIVERY_RETENTION_DAYS: "90" }, NOW), { payloads: 0, deliveries: 120 });
	assert.deepEqual(f.deliveries(), ["nova", "pendente", "repetindo"]);
});
