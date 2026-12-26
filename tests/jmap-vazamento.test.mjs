import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { format } from "node:util";

// Auditoria de vazamento do envio por JMAP. A chave do Resend, o corpo do e-mail e os endereços não podem
// aparecer em log, em mensagem de erro nem em resposta de falha, mesmo quando o provedor ou o banco
// devolvem esses dados no texto do erro.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-jmap-vazamento-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		handler: join(root, "src/lib/jmap/handler.ts"),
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
const { handleJmapRequest } = await load("handler");
const { generateApiKey } = await load("keys");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const CALLER_KEY = "re_chave_ficticia_do_cartorio_a_789";
const INSTALL_KEY = "re_chave_ficticia_da_instalacao_456";

async function fixture(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	sql.exec(`
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES
			('user-a', 'a@cartorio-a.test', 'Usuario A', 'x', 'user', 1),
			('user-b', 'b@cartorio-b.test', 'Usuario B', 'x', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, created_at) VALUES
			('dom-a', 'user-a', 'cartorio-a.test', 'zone-a', 'resend', 1),
			('dom-b', 'user-b', 'cartorio-b.test', 'zone-b', 'resend', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES
			('mb-a', 'user-a', 'dom-a', 'a', 1),
			('mb-b', 'user-b', 'dom-b', 'b', 1);
		INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, subject, text_body, status, created_at) VALUES
			('msg-a', 'mb-a', 'user-a', 'inbound', 'fora@fora.test', 'a@cartorio-a.test', 'Segredo-A-7731', 'corpo-so-de-a', 'received', 1),
			('msg-b', 'mb-b', 'user-b', 'inbound', 'fora@fora.test', 'b@cartorio-b.test', 'Segredo-B-4420', 'corpo-so-de-b', 'received', 1),
			('draft-b', 'mb-b', 'user-b', 'outbound', 'b@cartorio-b.test', 'destino@fora.test', 'Rascunho-B-5518', 'corpo', 'draft', 1);
	`);
	const keys = {};
	for (const actor of ["a", "b"]) {
		const issued = await generateApiKey();
		sql.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES (?, ?, 'teste', ?, ?, ?, ?, 1)")
			.run(`key-${actor}`, `user-${actor}`, issued.prefix, issued.hash, issued.sha256, JSON.stringify(["jmap"]));
		keys[actor] = issued.fullKey;
	}
	const env = {
		DB: database,
		RESEND_API_KEY: INSTALL_KEY,
		BUCKET: { put: async () => {}, get: async () => null, head: async () => null, delete: async () => {} },
	};
	const call = async (actor, methodCalls, headers = {}) => {
		const response = await handleJmapRequest(new Request("https://mail.test/jmap/api", {
			method: "POST",
			headers: { Authorization: `Bearer ${keys[actor]}`, "Content-Type": "application/json", ...headers },
			body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"], methodCalls }),
		}), env);
		const text = await response.text();
		return { status: response.status, text, json: JSON.parse(text) };
	};
	return { env, sql, call };
}

const BODY = "Corpo-Sigiloso-9917 do ato lavrado";
const SUBJECT = "Assunto-Sigiloso-5521";
const RECIPIENT = "pessoa.destino@fora-sigilo.test";
const SENDER = "a@cartorio-a.test";

/** Dublê do Resend. `reply` recebe o pedido e devolve a resposta, ou lança. */
function mockResend(t, reply) {
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => reply({ url: String(url), authorization: new Headers(init.headers ?? {}).get("authorization"), body: String(init.body ?? "") });
	t.after(() => { globalThis.fetch = realFetch; });
}

/** Guarda tudo o que o servidor escreve no console, já formatado como iria ao log. */
function captureLogs(t) {
	const lines = [];
	const methods = ["log", "info", "warn", "error", "debug"];
	const real = Object.fromEntries(methods.map((m) => [m, console[m]]));
	for (const m of methods) console[m] = (...args) => void lines.push(format(...args));
	t.after(() => { for (const m of methods) console[m] = real[m]; });
	return { text: () => lines.join("\n"), lines };
}

const send = (f) => f.call("a", [
	["Email/set", { accountId: "user-a", create: { d1: { mailboxIds: { "mb-a~drafts": true }, from: [{ email: SENDER }], to: [{ email: RECIPIENT }], subject: SUBJECT, bodyValues: { b: { value: BODY } }, textBody: [{ partId: "b", type: "text/plain" }] } } }, "a"],
	["EmailSubmission/set", { accountId: "user-a", create: { s1: { emailId: "#d1", identityId: `mb-a~${SENDER}` } } }, "b"],
], { "X-Mailflare-Resend-Key": CALLER_KEY });

const submission = (response) => response.json.methodResponses.find(([name, , id]) => id === "b" && name !== "Email/set")[1];
const jobErrors = (f) => f.sql.prepare("SELECT error FROM outbound_jobs").all().map((row) => row.error ?? "").join("\n");
function allTables(f) {
	const tables = f.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'messages_fts%'").all();
	return tables.map(({ name }) => JSON.stringify(f.sql.prepare(`SELECT * FROM "${name}"`).all())).join("\n");
}

function assertClean(text, where, { addresses = true } = {}) {
	assert.ok(!text.includes(CALLER_KEY), `${where}: traz a chave do Resend`);
	assert.ok(!text.includes(INSTALL_KEY), `${where}: traz a chave da instalação`);
	assert.ok(!text.includes("Corpo-Sigiloso"), `${where}: traz o corpo do e-mail`);
	assert.ok(!text.includes(SUBJECT), `${where}: traz o assunto`);
	if (addresses) assert.ok(!text.includes(RECIPIENT), `${where}: traz o endereço do destinatário`);
}

test("envio aceito não escreve chave, corpo nem endereço no log", async (t) => {
	const f = await fixture(t);
	let seen = null;
	mockResend(t, (request) => { seen = request; return new Response(JSON.stringify({ id: "resend-id-1" }), { status: 200, headers: { "content-type": "application/json" } }); });
	const logs = captureLogs(t);
	const response = await send(f);
	assert.ok(submission(response).created?.s1, response.text);
	// Sanidade: o dublê foi chamado com a chave e o corpo, então a busca abaixo procura o que de fato trafegou.
	assert.equal(seen.authorization, `Bearer ${CALLER_KEY}`);
	assert.ok(seen.body.includes(BODY) && seen.body.includes(RECIPIENT));
	const outcomes = logs.lines.filter((line) => line.includes('"email.send"')).map((line) => JSON.parse(line));
	assert.equal(outcomes.length, 1, "uma linha por envio");
	assert.deepEqual(Object.keys(outcomes[0]), ["event", "status", "provider", "durationMs"]);
	assert.equal(outcomes[0].status, "sent");
	assert.equal(outcomes[0].provider, "resend");
	assertClean(logs.text(), "log");
	assert.ok(!response.text.includes(CALLER_KEY), "resposta: traz a chave");
	assert.ok(!allTables(f).includes(CALLER_KEY), "banco: traz a chave");
});

test("provedor que recusa e devolve a chave, o corpo e o destinatário no erro não vaza nenhum deles", async (t) => {
	const f = await fixture(t);
	mockResend(t, (request) => new Response(JSON.stringify({ name: "validation_error", message: `Recusado. Authorization ${request.authorization}. Pedido: ${request.body} ${"detalhe ".repeat(400)}` }), { status: 422, headers: { "content-type": "application/json" } }));
	const logs = captureLogs(t);
	const response = await send(f);
	const failure = submission(response).notCreated?.s1;
	assert.ok(failure, response.text);
	assert.match(failure.description, /^Resend: Recusado/, "a parte útil do erro do provedor continua");
	assert.ok(failure.description.length <= 320, `descrição com ${failure.description.length} caracteres`);
	assertClean(JSON.stringify(failure), "resposta de falha");
	assertClean(logs.text(), "log");
	assert.match(logs.text(), /"event":"email\.send","status":"failed","provider":"resend"/);
	assertClean(jobErrors(f), "erro gravado no envio");
	assert.match(jobErrors(f), /Resend: Recusado/, "o erro foi gravado, a busca olhou o lugar certo");
	assert.ok(!allTables(f).includes(CALLER_KEY), "banco: traz a chave");
});

test("falha de rede cujo texto traz a chave não vaza", async (t) => {
	const f = await fixture(t);
	mockResend(t, (request) => { throw new Error(`connect ECONNRESET ao enviar com ${request.authorization} para ${RECIPIENT}: ${BODY}`); });
	const logs = captureLogs(t);
	const response = await send(f);
	const failure = submission(response).notCreated?.s1;
	assert.ok(failure, response.text);
	assertClean(JSON.stringify(failure), "resposta de falha");
	assertClean(logs.text(), "log");
	assertClean(jobErrors(f), "erro gravado no envio");
	assert.ok(!allTables(f).includes(CALLER_KEY), "banco: traz a chave");
});

test("falha do banco no envio não devolve SQL, corpo nem endereço, e o log não traz os parâmetros", async (t) => {
	const f = await fixture(t);
	mockResend(t, () => new Response(JSON.stringify({ id: "resend-id-1" }), { status: 200, headers: { "content-type": "application/json" } }));
	f.sql.exec("CREATE TRIGGER falha_injetada BEFORE INSERT ON outbound_jobs BEGIN SELECT RAISE(ABORT, 'falha injetada no banco'); END;");
	const logs = captureLogs(t);
	const response = await send(f);
	const failure = submission(response).notCreated?.s1;
	assert.ok(failure, response.text);
	assert.ok(!/insert into|params:/i.test(JSON.stringify(failure)), `resposta de falha traz SQL: ${JSON.stringify(failure).slice(0, 200)}`);
	assertClean(JSON.stringify(failure), "resposta de falha");
	assertClean(logs.text(), "log");
});

test("falha inesperada de um método responde serverFail e o log não traz os parâmetros da consulta", async (t) => {
	const f = await fixture(t);
	f.sql.exec("CREATE TRIGGER falha_injetada BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'falha injetada no banco'); END;");
	const logs = captureLogs(t);
	const response = await send(f);
	assert.equal(response.status, 200);
	assertClean(response.text, "resposta");
	assert.ok(!/insert into|params:/i.test(response.text), "resposta traz SQL");
	assertClean(logs.text(), "log");
	assert.match(logs.text() + response.text, /falha injetada|serverFail|notCreated/, "a falha aconteceu e foi registrada");
});
