import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Cada Cartório tem seu domínio, seu usuário e suas caixas. O teste confere, nos dois sentidos, que o usuário
// de um Cartório não lê lista, caixa nem mensagem do outro, e que a resposta é igual à de um id que não existe.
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
			('msg-a', 'mb-a', 'user-a', 'inbound', 'remetente-so-de-a@fora.test', 'a@cartorio-a.test', 'Segredo-A-7731', 'received', 1),
			('msg-b', 'mb-b', 'user-b', 'inbound', 'remetente-so-de-b@fora.test', 'b@cartorio-b.test', 'Segredo-B-4420', 'received', 1),
			('msg-b-shared', 'mb-b-shared', 'user-b', 'inbound', 'x@fora.test', 'balcao@cartorio-b.test', 'Segredo-B-balcao-9052', 'received', 1);
	`);
	const env = { DB: database, MAILFLARE_RUNTIME: "node", BUCKET: { async get() { return null; } } };
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	const sessions = { a: await createSession(env, "user-a"), b: await createSession(env, "user-b") };
	const request = (actor, path) => new Request(`https://mail.test${path}`, { headers: { Authorization: `Bearer ${sessions[actor]}`, Origin: "https://mail.test" } });
	return { env, sql, db: getDb(env), request };
}


// Cada lado tem o seu id, o seu segredo (assunto e remetente que só ele tem) e a caixa do outro como alvo.
const lados = [
	{ nome: "A para B", ator: "a", usuario: { id: "user-a", email: "a@cartorio-a.test", role: "user" }, proprios: { msg: "msg-a", caixa: "mb-a", caixas: ["mb-a"], segredo: "Segredo-A-7731", remetente: "remetente-so-de-a" }, alheios: { msgs: ["msg-b", "msg-b-shared"], caixas: ["mb-b", "mb-b-shared"], segredos: /Segredo-B|remetente-so-de-b/ } },
	{ nome: "B para A", ator: "b", usuario: { id: "user-b", email: "b@cartorio-b.test", role: "user" }, proprios: { msg: "msg-b", caixa: "mb-b", caixas: ["mb-b", "mb-b-shared"], segredo: "Segredo-B-4420", remetente: "remetente-so-de-b" }, alheios: { msgs: ["msg-a"], caixas: ["mb-a"], segredos: /Segredo-A|remetente-so-de-a/ } },
];
const NAO_ENCONTRADA = { status: 404, body: { error: "Not found" } };
const CAIXA_NAO_ENCONTRADA = { status: 404, body: { error: "Mailbox not found" } };

// Relê cru, por SELECT, que nada do outro Cartório mudou nem sumiu depois das chamadas.
const reler = (sql) => ({
	mensagens: sql.prepare("SELECT id, mailbox_id, user_id, subject, from_addr, status FROM messages ORDER BY id").all(),
	caixas: sql.prepare("SELECT id, user_id, domain_id, disabled FROM mailboxes ORDER BY id").all(),
});

for (const lado of lados) {
	test(`${lado.nome}: controle positivo, o usuário lê as próprias caixas e mensagens`, async (t) => {
		const f = await fixture(t);
		assert.deepEqual((await listAccessibleMailboxIds(f.db, lado.usuario)).sort(), lado.proprios.caixas);
		const resposta = await message.GET(f.request(lado.ator, `/api/messages/${lado.proprios.msg}`), context("messageId", lado.proprios.msg));
		assert.equal(resposta.status, 200);
		assert.match(JSON.stringify(await resposta.json()), new RegExp(lado.proprios.segredo));
		assert.equal((await detail.GET(f.request(lado.ator, `/api/mailboxes/${lado.proprios.caixa}`), context("id", lado.proprios.caixa))).status, 200);
	});

	test(`${lado.nome}: não lista a caixa do outro nem obtém nível de acesso`, async (t) => {
		const f = await fixture(t);
		const ids = await listAccessibleMailboxIds(f.db, lado.usuario);
		for (const id of lado.alheios.caixas) {
			assert.ok(!ids.includes(id));
			assert.equal(await getMailboxAccessLevel(f.db, lado.usuario, id), null);
		}
	});

	test(`${lado.nome}: mensagem do outro responde como id inexistente, sem vazar dado`, async (t) => {
		const f = await fixture(t);
		const antes = reler(f.sql);
		const inexistente = await strip(await message.GET(f.request(lado.ator, "/api/messages/nao-existe"), context("messageId", "nao-existe")));
		assert.deepEqual(inexistente, NAO_ENCONTRADA);
		for (const id of lado.alheios.msgs) {
			const resposta = await message.GET(f.request(lado.ator, `/api/messages/${id}`), context("messageId", id));
			const texto = await resposta.clone().text();
			assert.doesNotMatch(texto, lado.alheios.segredos);
			assert.deepEqual(await strip(resposta), NAO_ENCONTRADA);
		}
		assert.deepEqual(reler(f.sql), antes);
	});

	test(`${lado.nome}: detalhe da caixa do outro responde como caixa inexistente`, async (t) => {
		const f = await fixture(t);
		const antes = reler(f.sql);
		for (const id of [...lado.alheios.caixas, "nao-existe"]) {
			assert.deepEqual(await strip(await detail.GET(f.request(lado.ator, `/api/mailboxes/${id}`), context("id", id))), CAIXA_NAO_ENCONTRADA, id);
		}
		assert.deepEqual(reler(f.sql), antes);
	});

	test(`${lado.nome}: a lista de mensagens nunca traz linha do outro, com ou sem mailboxId`, async (t) => {
		const f = await fixture(t);
		const antes = reler(f.sql);
		const semFiltro = JSON.stringify(await (await list.GET(f.request(lado.ator, "/api/messages?status=received"), {})).json());
		assert.match(semFiltro, new RegExp(lado.proprios.segredo));
		assert.doesNotMatch(semFiltro, lado.alheios.segredos);
		for (const mailboxId of lado.alheios.caixas) {
			const filtrada = await list.GET(f.request(lado.ator, `/api/messages?status=received&mailboxId=${mailboxId}`), {});
			assert.equal(filtrada.status, 404);
			const corpo = JSON.stringify(await filtrada.json());
			assert.doesNotMatch(corpo, lado.alheios.segredos);
		}
		assert.deepEqual(reler(f.sql), antes);
		// As linhas do outro Cartório continuam no banco, com o dono original.
		for (const id of lado.alheios.msgs) assert.ok(antes.mensagens.some((row) => row.id === id));
	});
}
