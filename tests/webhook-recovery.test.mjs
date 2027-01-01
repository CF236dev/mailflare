import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Nova tentativa de webhook cujo horário passou com o serviço fora do ar. A fila do modo Node vive na
// memória, então o reinício perde o temporizador. A rotina retoma e não repete o que já foi entregue.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-webhook-recovery-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		recovery: join(root, "src/lib/email/webhook-recovery.ts"),
		webhooks: join(root, "src/lib/email/webhooks.ts"),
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
const { recoverOverdueWebhooks } = await load("recovery");
const { processWebhookRetry } = await load("webhooks");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

async function fixture(t, status = 200) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	sql.exec(`
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('user-a', 'a@cartorio-a.test', 'Usuario A', 'x', 'user', 1);
		INSERT INTO webhooks (id, user_id, url, secret, events, enabled, max_attempts, created_at) VALUES
			('ligado', 'user-a', 'https://destino.example.com/gancho', 'segredo-ficticio', '[]', 1, 3, 1),
			('desligado', 'user-a', 'https://destino.example.com/gancho', 'segredo-ficticio', '[]', 0, 3, 1);
	`);
	const calls = [];
	const queued = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		if (!String(url).startsWith("https://destino.example.com/")) return Response.json({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] });
		calls.push(init.headers["X-Email-Platform-Delivery"]);
		return new Response("", { status });
	};
	t.after(() => { globalThis.fetch = realFetch; });
	const now = Date.now();
	const at = (ms) => Math.floor((now + ms) / 1000);
	const delivery = (id, state, { retry = null, created = -HOUR, hook = "ligado", attempts = 1 } = {}) =>
		sql.prepare("INSERT INTO webhook_deliveries (id, webhook_id, event_type, payload, status, attempts, next_retry_at, created_at) VALUES (?, ?, 'message.outbound', '{}', ?, ?, ?, ?)")
			.run(id, hook, state, attempts, retry === null ? null : at(retry), at(created));
	const row = (id) => sql.prepare("SELECT status, attempts FROM webhook_deliveries WHERE id = ?").get(id);
	return { env: { DB: database, OUTBOUND_QUEUE: { send: async (message) => void queued.push(message) } }, calls, queued, delivery, row, now: new Date(now) };
}

test("depois de um reinício, a tentativa vencida e a interrompida saem uma vez só", async (t) => {
	const f = await fixture(t);
	f.delivery("vencida", "retrying", { retry: -10 * MINUTE });
	f.delivery("interrompida", "pending", { attempts: 0 });
	assert.deepEqual(await recoverOverdueWebhooks(f.env, f.now), { processed: 2, failed: 0 });
	assert.deepEqual(f.calls.sort(), ["interrompida", "vencida"]);
	assert.deepEqual(f.row("vencida"), { status: "delivered", attempts: 2 });
	assert.deepEqual(await recoverOverdueWebhooks(f.env, f.now), { processed: 0, failed: 0 });
	assert.equal(f.calls.length, 2);
});

test("não toca no que ainda está no prazo, no que terminou, no gancho desligado nem no antigo", async (t) => {
	const f = await fixture(t);
	f.delivery("recem-vencida", "retrying", { retry: -10_000 });
	f.delivery("futura", "retrying", { retry: 10 * MINUTE });
	f.delivery("em-andamento", "pending", { created: -MINUTE });
	f.delivery("entregue", "delivered", { retry: -HOUR });
	f.delivery("esgotada", "exhausted", { retry: -HOUR });
	f.delivery("desligada", "retrying", { retry: -HOUR, hook: "desligado" });
	f.delivery("antiga", "retrying", { retry: -25 * HOUR, created: -26 * HOUR });
	assert.deepEqual(await recoverOverdueWebhooks(f.env, f.now), { processed: 0, failed: 0 });
	assert.deepEqual(f.calls, []);
});

test("duas rodadas ao mesmo tempo chamam o destino uma vez", async (t) => {
	const f = await fixture(t);
	f.delivery("vencida", "retrying", { retry: -10 * MINUTE });
	await Promise.all([recoverOverdueWebhooks(f.env, f.now), recoverOverdueWebhooks(f.env, f.now)]);
	assert.deepEqual(f.calls, ["vencida"]);
});

test("destino que continua falhando segue a regra de tentativas e para no limite", async (t) => {
	const f = await fixture(t, 500);
	f.delivery("vencida", "retrying", { retry: -10 * MINUTE });
	await recoverOverdueWebhooks(f.env, f.now);
	assert.deepEqual(f.row("vencida"), { status: "retrying", attempts: 2 });
	assert.deepEqual(f.queued, [{ kind: "webhook.retry", deliveryId: "vencida" }]);
	await recoverOverdueWebhooks(f.env, new Date(f.now.getTime() + 10 * MINUTE));
	assert.deepEqual(f.row("vencida"), { status: "exhausted", attempts: 3 });
	assert.equal(f.queued.length, 1);
});

test("o temporizador não repete a entrega que a pessoa já refez pela tela", async (t) => {
	const f = await fixture(t);
	f.delivery("refeita", "delivered");
	f.delivery("esperando", "retrying", { retry: 0 });
	await processWebhookRetry(f.env, { kind: "webhook.retry", deliveryId: "refeita" });
	await processWebhookRetry(f.env, { kind: "webhook.retry", deliveryId: "esperando" });
	assert.deepEqual(f.calls, ["esperando"]);
});

test("temporizador atrasado junto com a retomada chama o destino uma vez", async (t) => {
	const f = await fixture(t);
	f.delivery("atrasada", "retrying", { retry: -2 * MINUTE });
	const timer = { kind: "webhook.retry", deliveryId: "atrasada" };
	await Promise.all([processWebhookRetry(f.env, timer), recoverOverdueWebhooks(f.env, f.now), processWebhookRetry(f.env, timer)]);
	assert.deepEqual(f.calls, ["atrasada"]);
});

test("tentativa cortada depois da reserva volta na retomada, e o Workers também roda a retomada", async (t) => {
	const f = await fixture(t);
	f.delivery("cortada", "retrying", { retry: 0 });
	const realQuery = f.env.DB.prepare.bind(f.env.DB);
	let calls = 0;
	f.env.DB.prepare = (query) => { calls += 1; if (calls > 1) throw new Error("banco fora"); return realQuery(query); };
	const timer = { kind: "webhook.retry", deliveryId: "cortada" };
	await assert.rejects(processWebhookRetry(f.env, timer));
	f.env.DB.prepare = realQuery;
	await processWebhookRetry(f.env, timer);
	assert.deepEqual(f.calls, []);
	await recoverOverdueWebhooks(f.env, new Date(f.now.getTime() + 7 * MINUTE));
	assert.deepEqual(f.calls, ["cortada"]);
	const worker = readFileSync(join(root, "worker.ts"), "utf8");
	assert.match(worker.slice(worker.indexOf("async scheduled(")), /recoverOverdueWebhooks\(env/);
});
