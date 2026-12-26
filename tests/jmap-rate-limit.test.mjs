import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Limite de taxa do JMAP pela entrada HTTP: um orçamento por chave de API e um por endereço do cliente,
// este contado antes de a chave ser conferida.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-jmap-rate-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		handler: join(root, "src/lib/jmap/handler.ts"),
		keys: join(root, "src/lib/api-keys.ts"),
		misc: join(root, "server/runtime/misc.ts"),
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
const { handleJmapRequest } = await load("handler");
const { generateApiKey } = await load("keys");
const { jmapRateLimiters, openRateLimiter } = await load("misc");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

async function fixture(t, limiters) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	sql.exec(`
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES
			('user-a', 'a@cartorio-a.test', 'Usuario A', 'x', 'user', 1),
			('user-b', 'b@cartorio-b.test', 'Usuario B', 'x', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES
			('dom-a', 'user-a', 'cartorio-a.test', 'zone-a', 1),
			('dom-b', 'user-b', 'cartorio-b.test', 'zone-b', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES
			('mb-a', 'user-a', 'dom-a', 'a', 1),
			('mb-b', 'user-b', 'dom-b', 'b', 1);
	`);
	const keys = {};
	for (const actor of ["a", "b"]) {
		const issued = await generateApiKey();
		sql.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES (?, ?, 'teste', ?, ?, ?, ?, 1)")
			.run(`key-${actor}`, `user-${actor}`, issued.prefix, issued.hash, issued.sha256, JSON.stringify(["jmap"]));
		keys[actor] = issued.fullKey;
	}
	const env = { DB: database, ...limiters };
	const call = (authorization, ip = "203.0.113.10") => handleJmapRequest(new Request("https://mail.test/jmap/api", {
		method: "POST",
		headers: { ...(authorization ? { Authorization: authorization } : {}), "Content-Type": "application/json", "x-mailflare-client-ip": ip },
		body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [["Mailbox/get", { accountId: null }, "a"]] }),
	}), env);
	return { env, keys, call };
}

test("sem limitador configurado nada é recusado", async (t) => {
	const f = await fixture(t, {});
	for (let i = 0; i < 8; i++) assert.equal((await f.call(`Bearer ${f.keys.a}`)).status, 200);
});

test("a chave que estoura o orçamento recebe 429 com Retry-After, e a chave do outro Cartório segue atendida", async (t) => {
	const f = await fixture(t, { JMAP_RATE_LIMIT: openRateLimiter(3, 60) });
	for (let i = 0; i < 3; i++) assert.equal((await f.call(`Bearer ${f.keys.a}`)).status, 200, `pedido ${i + 1}`);
	const refused = await f.call(`Bearer ${f.keys.a}`);
	assert.equal(refused.status, 429);
	assert.equal(refused.headers.get("Retry-After"), "60");
	const body = await refused.json();
	assert.equal(body.type, "urn:ietf:params:jmap:error:limit");
	assert.equal(body.limit, "rateLimit");
	assert.ok(!JSON.stringify(body).includes("mb-a"), "a recusa não traz dado da caixa");
	assert.equal((await f.call(`Bearer ${f.keys.b}`)).status, 200, "o orçamento é por chave");
	// A sessão e o download gastam o mesmo orçamento: a recusa vale para toda a entrada /jmap.
	const session = await handleJmapRequest(new Request("https://mail.test/jmap/session", { headers: { Authorization: `Bearer ${f.keys.a}` } }), f.env);
	assert.equal(session.status, 429);
});

test("pedido sem chave válida não gasta o orçamento de nenhuma chave", async (t) => {
	const f = await fixture(t, { JMAP_RATE_LIMIT: openRateLimiter(2, 60) });
	for (let i = 0; i < 6; i++) assert.equal((await f.call("Bearer mf_chave_que_nao_existe_000")).status, 401);
	assert.equal((await f.call(`Bearer ${f.keys.a}`)).status, 200);
});

test("o orçamento por endereço conta antes da chave e trava a adivinhação", async (t) => {
	const f = await fixture(t, { JMAP_CLIENT_RATE_LIMIT: openRateLimiter(4, 60) });
	for (let i = 0; i < 4; i++) assert.equal((await f.call("Bearer mf_chave_que_nao_existe_000")).status, 401, `tentativa ${i + 1}`);
	assert.equal((await f.call("Bearer mf_chave_que_nao_existe_000")).status, 429);
	// Estourado o orçamento, nem a chave certa passa por aquele endereço: a recusa vem antes da conferência.
	assert.equal((await f.call(`Bearer ${f.keys.a}`)).status, 429);
	assert.equal((await f.call(null)).status, 429);
	// Outro endereço não é afetado.
	assert.equal((await f.call(`Bearer ${f.keys.a}`, "203.0.113.99")).status, 200);
});

test("limitador configurado que falha recusa o pedido, não libera", async (t) => {
	const broken = { limit: async () => { throw new Error("limitador fora do ar"); } };
	const warn = console.warn;
	console.warn = () => {};
	t.after(() => { console.warn = warn; });
	const perKey = await fixture(t, { JMAP_RATE_LIMIT: broken });
	assert.equal((await perKey.call(`Bearer ${perKey.keys.a}`)).status, 429);
	const perClient = await fixture(t, { JMAP_CLIENT_RATE_LIMIT: broken });
	assert.equal((await perClient.call(`Bearer ${perClient.keys.a}`)).status, 429);
});

test("no servidor próprio o limite vem ligado, com teto conservador, e só o zero desliga", async () => {
	const count = async (limiter, key) => {
		let allowed = 0;
		while ((await limiter.limit({ key })).success) allowed++;
		return allowed;
	};
	const defaults = jmapRateLimiters({});
	assert.equal(await count(defaults.JMAP_RATE_LIMIT, "k"), 300);
	assert.equal(await count(defaults.JMAP_CLIENT_RATE_LIMIT, "c"), 1200);
	const tuned = jmapRateLimiters({ JMAP_RATE_LIMIT_PER_MINUTE: "5", JMAP_CLIENT_RATE_LIMIT_PER_MINUTE: " 7 " });
	assert.equal(await count(tuned.JMAP_RATE_LIMIT, "k"), 5);
	assert.equal(await count(tuned.JMAP_CLIENT_RATE_LIMIT, "c"), 7);
	const off = jmapRateLimiters({ JMAP_RATE_LIMIT_PER_MINUTE: "0", JMAP_CLIENT_RATE_LIMIT_PER_MINUTE: "0" });
	assert.equal(off.JMAP_RATE_LIMIT, undefined);
	assert.equal(off.JMAP_CLIENT_RATE_LIMIT, undefined);
	// Valor inválido não desliga o limite: fica o padrão.
	for (const bad of ["", "abc", "-1", "1.5", "off"]) {
		const limiters = jmapRateLimiters({ JMAP_RATE_LIMIT_PER_MINUTE: bad, JMAP_CLIENT_RATE_LIMIT_PER_MINUTE: bad });
		assert.equal(await count(limiters.JMAP_RATE_LIMIT, "k"), 300, `valor "${bad}"`);
		assert.equal(await count(limiters.JMAP_CLIENT_RATE_LIMIT, "c"), 1200, `valor "${bad}"`);
	}
});
