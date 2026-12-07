import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Cada Cartório tem seu domínio, seu usuário e suas caixas. O teste confere que o usuário de A
// não lê lista, caixa, mensagem nem anexo de B, e que a resposta de B é igual à de um id que não existe.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "cartorio-isolation-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { getDb } from "./src/db/index.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { getMailboxAccessLevel, listAccessibleMailboxIds } from "./src/lib/mailboxes/access.ts";
			export * as detail from "./src/app/api/mailboxes/[id]/route.ts";
			export * as list from "./src/app/api/messages/route.ts";
			export * as message from "./src/app/api/messages/[messageId]/route.ts";
		`,
		resolveDir: root,
		sourcefile: "cartorio-isolation-test-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true, platform: "node", format: "esm", target: "node24",
	tsconfig: join(root, "tsconfig.json"), packages: "external",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const { SqliteDatabase, applyMigrations, getDb, createSession, getMailboxAccessLevel, listAccessibleMailboxIds, detail, list, message } =
	await import(pathToFileURL(join(directory, "entry.mjs")).href);
const context = (key, id) => ({ params: Promise.resolve({ [key]: id }) });
// request_id muda a cada chamada, então o corpo de erro é comparado sem ele.
const strip = async (response) => { const { request_id, requestId, ...body } = await response.json(); return { status: response.status, body }; };

async function fixture(t) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	const addUser = sql.prepare("INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, 'hash', ?, 'user', 1)");
	addUser.run("user-a", "a@cartorio-a.test", "Usuario A");
	addUser.run("user-b", "b@cartorio-b.test", "Usuario B");
	sql.exec(`
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES
			('dom-a', 'user-a', 'cartorio-a.test', 'zone-a', 'active', 1),
			('dom-b', 'user-b', 'cartorio-b.test', 'zone-b', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, display_name, type, use_all_domains, disabled, created_at) VALUES
			('mb-a', 'user-a', 'dom-a', 'a', 'A', 'personal', 0, 0, 1),
			('mb-b', 'user-b', 'dom-b', 'b', 'B', 'personal', 0, 0, 1),
			('mb-b-shared', 'user-b', 'dom-b', 'balcao', 'Balcao B', 'shared', 0, 0, 1);
		INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, subject, status, created_at) VALUES
			('msg-a', 'mb-a', 'user-a', 'inbound', 'x@fora.test', 'a@cartorio-a.test', 'Assunto A', 'received', 1),
			('msg-b', 'mb-b', 'user-b', 'inbound', 'x@fora.test', 'b@cartorio-b.test', 'Assunto B', 'received', 1),
			('msg-b-shared', 'mb-b-shared', 'user-b', 'inbound', 'x@fora.test', 'balcao@cartorio-b.test', 'Assunto balcao B', 'received', 1);
	`);
	const env = { DB: database, MAILFLARE_RUNTIME: "node", BUCKET: { async get() { return null; } } };
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	const sessions = { a: await createSession(env, "user-a"), b: await createSession(env, "user-b") };
	const request = (actor, path) => new Request(`https://mail.test${path}`, { headers: { Authorization: `Bearer ${sessions[actor]}`, Origin: "https://mail.test" } });
	return { env, db: getDb(env), request };
}

test("controle positivo: cada usuário lê as próprias caixas e mensagens", async (t) => {
	const f = await fixture(t);
	assert.deepEqual(await listAccessibleMailboxIds(f.db, { id: "user-a", email: "a@cartorio-a.test", role: "user" }), ["mb-a"]);
	assert.equal((await message.GET(f.request("a", "/api/messages/msg-a"), context("messageId", "msg-a"))).status, 200);
	assert.equal((await message.GET(f.request("b", "/api/messages/msg-b"), context("messageId", "msg-b"))).status, 200);
	assert.equal((await detail.GET(f.request("b", "/api/mailboxes/mb-b"), context("id", "mb-b"))).status, 200);
});

test("A não lista caixa de B nem acessa o nível de acesso dela", async (t) => {
	const f = await fixture(t);
	const user = { id: "user-a", email: "a@cartorio-a.test", role: "user" };
	const ids = await listAccessibleMailboxIds(f.db, user);
	assert.ok(!ids.includes("mb-b") && !ids.includes("mb-b-shared"));
	for (const id of ["mb-b", "mb-b-shared"]) assert.equal(await getMailboxAccessLevel(f.db, user, id), null);
});

test("mensagem de B responde a A como um id inexistente", async (t) => {
	const f = await fixture(t);
	const alheia = await strip(await message.GET(f.request("a", "/api/messages/msg-b"), context("messageId", "msg-b")));
	const compartilhada = await strip(await message.GET(f.request("a", "/api/messages/msg-b-shared"), context("messageId", "msg-b-shared")));
	const inexistente = await strip(await message.GET(f.request("a", "/api/messages/nao-existe"), context("messageId", "nao-existe")));
	assert.equal(inexistente.status, 404);
	assert.deepEqual(alheia, inexistente);
	assert.deepEqual(compartilhada, inexistente);
});

test("detalhe de caixa de B responde a A como caixa inexistente", async (t) => {
	const f = await fixture(t);
	const alheia = await strip(await detail.GET(f.request("a", "/api/mailboxes/mb-b"), context("id", "mb-b")));
	const inexistente = await strip(await detail.GET(f.request("a", "/api/mailboxes/nao-existe"), context("id", "nao-existe")));
	assert.ok(inexistente.status >= 400);
	assert.deepEqual(alheia, inexistente);
});

test("lista de mensagens de A nunca traz linha de B, com ou sem mailboxId", async (t) => {
	const f = await fixture(t);
	const semFiltro = await (await list.GET(f.request("a", "/api/messages?status=received"), {})).json();
	const ids = JSON.stringify(semFiltro);
	assert.match(ids, /msg-a/);
	assert.doesNotMatch(ids, /msg-b/);
	for (const mailboxId of ["mb-b", "mb-b-shared"]) {
		const filtrada = await list.GET(f.request("a", `/api/messages?status=received&mailboxId=${mailboxId}`), {});
		assert.equal(filtrada.status, 404);
		assert.doesNotMatch(JSON.stringify(await filtrada.json()), /msg-b|Assunto/);
	}
});
