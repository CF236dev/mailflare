import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// O mailflare é a estrutura por baixo do MailCart e não abre tela: o login delas não passa pelo IdP. A caixa e a chave JMAP nascem
// por comando no servidor.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-telas-fechadas-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		paths: join(root, "server/runtime/served-paths.ts"),
		provision: join(root, "src/lib/mailboxes/provision-jmap.ts"),
		handler: join(root, "src/lib/jmap/handler.ts"),
		db: join(root, "src/db/index.ts"),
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
const { isServedPath } = await load("paths");
const { provisionJmapMailbox } = await load("provision");
const { handleJmapRequest } = await load("handler");
const { createDb } = await load("db");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const KEY_A = `ep_${"a".repeat(40)}`;
const KEY_B = `ep_${"b".repeat(40)}`;

async function fixture(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const create = (address, key, extra = {}) => provisionJmapMailbox(createDb(database), { address, key, sendingProvider: "resend", receivingProvider: "none", ...extra });
	const count = (table) => database.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
	const env = { DB: database };
	const status = async (key) => (await handleJmapRequest(new Request("http://x/jmap/session", { headers: { Authorization: `Bearer ${key}` } }), env)).status;
	const names = async (key) => {
		const call = (path, init = {}) => handleJmapRequest(new Request(`http://0.0.0.0:3000${path}`, { ...init, headers: { Authorization: `Bearer ${key}` } }), env);
		const session = await (await call("/jmap/session")).json();
		const accountId = Object.keys(session.accounts)[0];
		const response = await call("/jmap/api", { method: "POST", body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:submission"], methodCalls: [["Identity/get", { accountId, ids: null }, "0"]] }) });
		return (await response.json()).methodResponses[0][1].list.map((identity) => identity.email);
	};
	return { sql: database.db, create, count, names, status };
}

test("o mailflare atende só saúde, JMAP e entregas assinadas", () => {
	for (const path of ["/api/health", "/.well-known/jmap", "/jmap/session", "/jmap/api", "/jmap/download/conta/blob/ato%20final.pdf?type=a", "/api/inbound", "/api/inbound/resend", "/api/inbound/ses?token=x"]) {
		assert.equal(isServedPath(path), true, path);
	}
	for (const path of [
		"/", "/setup", "/login", "/register", "/inbox", "/admin", "/api/setup/status", "/api/auth/register", "/api/auth/login", "/api/auth/device", "/api/messages", "/api/v1/storage", "/api/realtime", "/_next/static/x.js", "/api/health/../setup",
		"/jmap", "/jmap/", "/jmap/../setup", "/jmap/%2e%2e/setup", "/jmap/..%2fsetup", "/jmap/x%2f..%2f..%2fsetup", "/jmap/..\\setup", "/jmap/%5c..%5csetup", "/jmap//setup", "/jmap/%zz", "//setup", "http://x/setup", "/JMAP/session",
	]) assert.equal(isServedPath(path), false, path);
});

test("o servidor confere o caminho antes de entregar ao Next e não tem variável que abra as telas", () => {
	for (const [file, guardText, next] of [["server/index.ts", "if (!isServedPath(", "void handle(request, response"], ["worker.ts", "if (!isServedPath(", "vinextHandler.fetch("]]) {
		const source = readFileSync(join(root, file), "utf8");
		const guard = source.indexOf(guardText);
		assert.ok(guard > 0 && guard < source.indexOf(next), file);
		assert.equal(source.split(next).length, 2, `${file}: uma entrada só`);
		assert.doesNotMatch(source, /getUserFromSession/, file);
	}
	assert.doesNotMatch(readFileSync(join(root, "server/runtime/served-paths.ts"), "utf8"), /process\.env/);
});

test("o endereço de descoberta do JMAP não cita o endereço interno do servidor", async () => {
	const response = await handleJmapRequest(new Request("http://0.0.0.0:3000/.well-known/jmap"), {});
	assert.equal(response.status, 301);
	assert.equal(response.headers.get("location"), "/jmap/session");
});

test("cada chave criada lê só a própria caixa, no mesmo domínio ou em outro", async (t) => {
	const f = await fixture(t);
	await f.create("Atos@Cartorio-A.test", KEY_A, { displayName: "Atos" });
	await f.create("protesto@cartorio-a.test", KEY_B);
	assert.deepEqual(await f.names(KEY_A), ["atos@cartorio-a.test"]);
	assert.deepEqual(await f.names(KEY_B), ["protesto@cartorio-a.test"]);
	assert.equal(f.count("domains"), 1);
	assert.equal(f.sql.prepare("SELECT count(*) AS n FROM users WHERE password_hash != '!passkey-only' OR role != 'user'").get().n, 0);
	assert.equal(f.sql.prepare("SELECT count(*) AS n FROM api_keys WHERE key_hash LIKE '%ep_%' OR scopes != '[\"jmap\"]'").get().n, 0);
});

test("repetir o comando não muda nada, e chave nova entra ao lado da antiga", async (t) => {
	const f = await fixture(t);
	const first = await f.create("atos@cartorio-a.test", KEY_A);
	const again = await f.create("atos@cartorio-a.test", KEY_A);
	assert.deepEqual(again, { ...first, createdDomain: false, createdMailbox: false, createdKey: false });
	assert.deepEqual([f.count("users"), f.count("mailboxes"), f.count("api_keys")], [2, 1, 1]);
	assert.equal((await f.create("atos@cartorio-a.test", KEY_B)).createdKey, true);
	assert.deepEqual(await f.names(KEY_A), await f.names(KEY_B));
});

test("recusa antes de gravar: chave fraca, chave de outra caixa, endereço inválido e domínio de outra origem", async (t) => {
	const f = await fixture(t);
	await f.create("atos@cartorio-a.test", KEY_A);
	f.sql.exec(`
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('tela', 'dono@cartorio-b.test', 'Dono', 'x', 'admin', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('dom-b', 'tela', 'cartorio-b.test', 'zona', 1);
	`);
	const before = ["users", "domains", "mailboxes", "api_keys"].map(f.count);
	await assert.rejects(f.create("b@cartorio-c.test", "ep_curta"), /key must/);
	await assert.rejects(f.create("b@cartorio-c.test", KEY_A), /another mailbox/);
	await assert.rejects(f.create("sem-arroba", KEY_B), /not valid/);
	await assert.rejects(f.create("b@cartorio-b.test", KEY_B), /another way/);
	await assert.rejects(f.create("b@cartorio-a.test", KEY_B, { sendingProvider: "none" }), /other providers/);
	assert.deepEqual(["users", "domains", "mailboxes", "api_keys"].map(f.count), before);
});

test("trocar a chave desliga só as outras chaves daquela caixa, sem apagar linha", async (t) => {
	const f = await fixture(t);
	const [other, fresh] = [`ep_${"c".repeat(40)}`, `ep_${"d".repeat(40)}`];
	await f.create("atos@cartorio-a.test", KEY_A);
	await f.create("atos@cartorio-a.test", KEY_B);
	await f.create("protesto@cartorio-a.test", other);
	assert.equal((await f.create("atos@cartorio-a.test", fresh, { revokeOthers: true })).revokedKeys, 2);
	assert.deepEqual(await Promise.all([KEY_A, KEY_B, fresh, other].map(f.status)), [401, 401, 200, 200]);
	assert.equal(await f.status("!revoked"), 401);
	assert.equal(f.count("api_keys"), 4);
	assert.equal((await f.create("atos@cartorio-a.test", fresh, { revokeOthers: true })).revokedKeys, 0);
});
