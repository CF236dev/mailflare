import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Falhas do JMAP pela entrada HTTP: corpo acima do limite (com e sem Content-Length), corpo cortado
// no meio, excesso de chamadas e JSON inválido. Nenhuma delas pode guardar dado nem derrubar o servidor.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-jmap-falha-"));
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
	const stored = [];
	const env = { DB: database, BUCKET: { put: async (key, body) => void stored.push({ key, size: body.byteLength }) }, ...limiters };
	const call = (authorization, ip = "203.0.113.10") => handleJmapRequest(new Request("https://mail.test/jmap/api", {
		method: "POST",
		headers: { ...(authorization ? { Authorization: authorization } : {}), "Content-Type": "application/json", "x-mailflare-client-ip": ip },
		body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [["Mailbox/get", { accountId: null }, "a"]] }),
	}), env);
	return { env, keys, call, stored };
}

const MB = 1024 * 1024;
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

/** Corpo em pedaços, sem Content-Length. `read` conta quantos pedaços o servidor chegou a puxar. */
function chunked(total, { failAfter } = {}) {
	const state = { pulled: 0 };
	const chunk = new Uint8Array(MB).fill(0x20);
	const body = new ReadableStream({
		pull(controller) {
			if (failAfter !== undefined && state.pulled >= failAfter) return controller.error(new Error("conexão cortada"));
			if (state.pulled * MB >= total) return controller.close();
			state.pulled++;
			controller.enqueue(chunk);
		},
	}, { highWaterMark: 0 });
	return { body, state };
}

const post = (f, path, init) => handleJmapRequest(new Request(`https://mail.test${path}`, { method: "POST", duplex: "half", ...init, headers: { Authorization: `Bearer ${f.keys.a}`, ...init.headers } }), f.env);

async function assertLimit(response, status, limit) {
	assert.equal(response.status, status);
	const problem = await response.json();
	assert.equal(problem.type, "urn:ietf:params:jmap:error:limit");
	assert.equal(problem.limit, limit);
}

test("pedido com Content-Length acima do limite é recusado sem ler o corpo", async (t) => {
	const f = await fixture(t, {});
	const { body, state } = chunked(64 * MB);
	const response = await post(f, "/jmap/api", { body, headers: { "Content-Type": "application/json", "Content-Length": String(11 * MB) } });
	await assertLimit(response, 400, "maxSizeRequest");
	assert.equal(state.pulled, 0, "nenhum pedaço do corpo foi lido");
});

test("pedido em pedaços, sem Content-Length, é cortado ao passar do limite", async (t) => {
	const f = await fixture(t, {});
	const { body, state } = chunked(64 * MB);
	const response = await post(f, "/jmap/api", { body, headers: { "Content-Type": "application/json" } });
	await assertLimit(response, 400, "maxSizeRequest");
	assert.ok(state.pulled <= 12, `a leitura parou perto dos 10 MB, leu ${state.pulled} MB de 64`);
});

test("pedido no limite exato passa e pedido um byte acima é recusado", async (t) => {
	const f = await fixture(t, {});
	const json = JSON.stringify({ using: USING, methodCalls: [["Mailbox/get", { accountId: "user-a" }, "a"]] });
	const padded = (size) => new TextEncoder().encode(json + " ".repeat(size - json.length));
	const stream = (bytes) => new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
	const ok = await post(f, "/jmap/api", { body: stream(padded(10 * MB)), headers: { "Content-Type": "application/json" } });
	assert.equal(ok.status, 200);
	assert.equal((await ok.json()).methodResponses[0][0], "Mailbox/get");
	await assertLimit(await post(f, "/jmap/api", { body: stream(padded(10 * MB + 1)), headers: { "Content-Type": "application/json" } }), 400, "maxSizeRequest");
});

test("envio de anexo acima do limite é recusado e nada vai ao armazenamento", async (t) => {
	const f = await fixture(t, {});
	const declared = chunked(64 * MB);
	await assertLimit(await post(f, "/jmap/upload/user-a", { body: declared.body, headers: { "Content-Type": "application/pdf", "Content-Length": String(11 * MB) } }), 413, "maxSizeUpload");
	assert.equal(declared.state.pulled, 0);
	const undeclared = chunked(64 * MB);
	await assertLimit(await post(f, "/jmap/upload/user-a", { body: undeclared.body, headers: { "Content-Type": "application/pdf" } }), 413, "maxSizeUpload");
	assert.ok(undeclared.state.pulled <= 12, `leu ${undeclared.state.pulled} MB de 64`);
	assert.deepEqual(f.stored, [], "nenhum objeto foi gravado");
	// O mesmo caminho aceita o anexo dentro do limite.
	const small = await post(f, "/jmap/upload/user-a", { body: new Uint8Array(2048), headers: { "Content-Type": "application/pdf" } });
	assert.equal(small.status, 201);
	assert.equal((await small.json()).size, 2048);
	assert.equal(f.stored.length, 1);
	assert.equal(f.stored[0].size, 2048);
});

test("corpo cortado no meio da transferência não grava nada", async (t) => {
	const f = await fixture(t, {});
	const cut = chunked(8 * MB, { failAfter: 2 });
	await assert.rejects(post(f, "/jmap/upload/user-a", { body: cut.body, headers: { "Content-Type": "application/pdf" } }), /conexão cortada/);
	assert.deepEqual(f.stored, [], "anexo pela metade não é gravado");
	// O servidor segue atendendo a mesma chave depois da falha.
	assert.equal((await f.call(`Bearer ${f.keys.a}`)).status, 200);
});

test("JSON inválido e JSON que não é UTF-8 respondem notJSON", async (t) => {
	const f = await fixture(t, {});
	for (const body of [new TextEncoder().encode('{"using": ['), new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), new Uint8Array(0)]) {
		const response = await post(f, "/jmap/api", { body, headers: { "Content-Type": "application/json" } });
		assert.equal(response.status, 400);
		assert.equal((await response.json()).type, "urn:ietf:params:jmap:error:notJSON");
	}
});

test("pedido com mais chamadas que o limite é recusado inteiro", async (t) => {
	const f = await fixture(t, {});
	const calls = (n) => JSON.stringify({ using: USING, methodCalls: Array.from({ length: n }, (_, i) => ["Mailbox/get", { accountId: "user-a" }, `c${i}`]) });
	const ok = await post(f, "/jmap/api", { body: calls(32), headers: { "Content-Type": "application/json" } });
	assert.equal(ok.status, 200);
	assert.equal((await ok.json()).methodResponses.length, 32);
	await assertLimit(await post(f, "/jmap/api", { body: calls(33), headers: { "Content-Type": "application/json" } }), 400, "maxCallsInRequest");
});
