import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Entrada HTTP do JMAP (handleJmapRequest), com chave de API de verdade no banco.
// Dois Cartórios, um usuário e uma caixa cada. Confere nos dois sentidos que a chave de um
// não lê, não altera e não envia pela caixa do outro, e que o cabeçalho X-Mailflare-Resend-Key
// lido na entrada chega ao Resend só no envio.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-jmap-http-"));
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

function mockResend(t) {
	const calls = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		calls.push({ url: String(url), authorization: new Headers(init.headers ?? {}).get("authorization") });
		return new Response(JSON.stringify({ id: "resend-id-1" }), { status: 200, headers: { "content-type": "application/json" } });
	};
	t.after(() => { globalThis.fetch = realFetch; });
	return calls;
}

const snapshot = (sql) => JSON.stringify(sql.prepare("SELECT id, mailbox_id, user_id, subject, status, starred, read FROM messages ORDER BY id").all());

const sides = [
	{ name: "A para B", actor: "a", account: "user-a", own: { message: "msg-a", mailbox: "mb-a", address: "a@cartorio-a.test", secret: /Segredo-A-7731/ }, other: { messages: ["msg-b", "draft-b"], mailbox: "mb-b", address: "b@cartorio-b.test", secrets: /Segredo-B|corpo-so-de-b|Rascunho-B|cartorio-b/ } },
	{ name: "B para A", actor: "b", account: "user-b", own: { message: "msg-b", mailbox: "mb-b", address: "b@cartorio-b.test", secret: /Segredo-B-4420/ }, other: { messages: ["msg-a"], mailbox: "mb-a", address: "a@cartorio-a.test", secrets: /Segredo-A|corpo-so-de-a|cartorio-a/ } },
];

test("sem chave a entrada responde 401, e chave sem o escopo jmap responde 403", async (t) => {
	const f = await fixture(t);
	const bare = await handleJmapRequest(new Request("https://mail.test/jmap/api", { method: "POST", body: "{}" }), f.env);
	assert.equal(bare.status, 401);
	const wrong = await handleJmapRequest(new Request("https://mail.test/jmap/api", { method: "POST", headers: { Authorization: "Bearer mf_chave_que_nao_existe_000" }, body: "{}" }), f.env);
	assert.equal(wrong.status, 401);
	f.sql.prepare("UPDATE api_keys SET scopes = ? WHERE id = 'key-a'").run(JSON.stringify(["messages:read"]));
	const scoped = await f.call("a", [["Mailbox/get", {}, "x"]]);
	assert.equal(scoped.status, 403);
});

for (const side of sides) {
	test(`${side.name}: controle positivo, a chave lê a própria mensagem`, async (t) => {
		const f = await fixture(t);
		const own = await f.call(side.actor, [["Email/get", { accountId: side.account, ids: [side.own.message], properties: ["subject"] }, "x"]]);
		assert.equal(own.status, 200);
		assert.match(own.text, side.own.secret);
	});

	test(`${side.name}: lista, busca e leitura não trazem nada do outro Cartório`, async (t) => {
		const f = await fixture(t);
		const before = snapshot(f.sql);
		const response = await f.call(side.actor, [
			["Mailbox/get", { accountId: side.account }, "a"],
			["Email/query", { accountId: side.account }, "b"],
			["Email/query", { accountId: side.account, filter: { inMailbox: `${side.other.mailbox}~inbox` } }, "c"],
			["Email/get", { accountId: side.account, ids: side.other.messages, properties: ["subject", "preview", "from", "to"] }, "d"],
			["Thread/get", { accountId: side.account, ids: side.other.messages }, "e"],
			["Identity/get", { accountId: side.account }, "f"],
		]);
		assert.equal(response.status, 200);
		assert.doesNotMatch(response.text, side.other.secrets);
		const get = response.json.methodResponses.find(([, , id]) => id === "d")[1];
		assert.deepEqual(get.list ?? [], [], JSON.stringify(get));
		assert.deepEqual([...(get.notFound ?? [])].sort(), [...side.other.messages].sort());
		assert.equal(snapshot(f.sql), before);
	});

	test(`${side.name}: accountId do outro é recusado`, async (t) => {
		const f = await fixture(t);
		const otherAccount = side.account === "user-a" ? "user-b" : "user-a";
		const response = await f.call(side.actor, [["Email/query", { accountId: otherAccount }, "a"]]);
		assert.equal(response.json.methodResponses[0][0], "error", response.text);
		assert.equal(response.json.methodResponses[0][1].type, "accountNotFound", response.text);
		assert.doesNotMatch(response.text, side.other.secrets);
	});

	test(`${side.name}: alterar, apagar e mover mensagem do outro não muda nada`, async (t) => {
		const f = await fixture(t);
		const before = snapshot(f.sql);
		const target = side.other.messages[0];
		const response = await f.call(side.actor, [
			["Email/set", { accountId: side.account, update: { [target]: { "keywords/$flagged": true, mailboxIds: { [`${side.own.mailbox}~inbox`]: true } } } }, "a"],
			["Email/set", { accountId: side.account, destroy: [target] }, "b"],
		]);
		assert.equal(response.status, 200);
		const [update, destroy] = response.json.methodResponses.map(([, body]) => body);
		assert.ok(update.notUpdated?.[target], response.text);
		assert.ok(destroy.notDestroyed?.[target], response.text);
		assert.doesNotMatch(response.text, side.other.secrets);
		assert.equal(snapshot(f.sql), before);
	});

	test(`${side.name}: não envia pela identidade nem pelo rascunho do outro`, async (t) => {
		const f = await fixture(t);
		const sent = mockResend(t);
		const before = snapshot(f.sql);
		const response = await f.call(side.actor, [
			["Email/set", { accountId: side.account, create: { d1: { mailboxIds: { [`${side.own.mailbox}~drafts`]: true }, from: [{ email: side.own.address }], to: [{ email: "destino@fora.test" }], subject: "Oi", bodyValues: { b: { value: "Corpo" } }, textBody: [{ partId: "b", type: "text/plain" }] } } }, "a"],
			["EmailSubmission/set", { accountId: side.account, create: { s1: { emailId: "#d1", identityId: `${side.other.mailbox}~${side.other.address}` } } }, "b"],
			// Só A tem um rascunho alheio para tentar: o draft-b é de B.
			...(side.actor === "a" ? [["EmailSubmission/set", { accountId: side.account, create: { s2: { emailId: "draft-b", identityId: `mb-a~${side.own.address}` } } }, "c"]] : []),
		], { "X-Mailflare-Resend-Key": CALLER_KEY });
		assert.equal(response.status, 200);
		const draft = response.json.methodResponses.find(([, , id]) => id === "a")[1];
		assert.ok(draft.created?.d1, response.text);
		const first = response.json.methodResponses.find(([, , id]) => id === "b")[1];
		assert.ok(first.notCreated?.s1, response.text);
		if (side.actor === "a") {
			const second = response.json.methodResponses.find(([, , id]) => id === "c")[1];
			assert.ok(second.notCreated?.s2, response.text);
		}
		assert.equal(sent.filter((call) => /\/emails(\?|$)/.test(call.url)).length, 0, "nada saiu para o Resend");
		assert.equal(f.sql.prepare("SELECT count(*) AS n FROM outbound_jobs").get().n, 0);
		assert.equal(f.sql.prepare("SELECT status FROM messages WHERE id = 'draft-b'").get().status, "draft");
		assert.ok(before.length > 0);
	});
}

test("o cabeçalho X-Mailflare-Resend-Key lido na entrada HTTP é a chave que chega ao Resend, só no envio", async (t) => {
	const f = await fixture(t);
	const sent = mockResend(t);
	const read = await f.call("a", [["Email/get", { accountId: "user-a", ids: ["msg-a"] }, "x"]], { "X-Mailflare-Resend-Key": CALLER_KEY });
	assert.equal(read.status, 200);
	assert.equal(sent.length, 0, "leitura não chama o provedor");
	const response = await f.call("a", [
		["Email/set", { accountId: "user-a", create: { d1: { mailboxIds: { "mb-a~drafts": true }, from: [{ email: "a@cartorio-a.test" }], to: [{ email: "destino@fora.test" }], subject: "Oi", bodyValues: { b: { value: "Corpo" } }, textBody: [{ partId: "b", type: "text/plain" }] } } }, "a"],
		["EmailSubmission/set", { accountId: "user-a", create: { s1: { emailId: "#d1", identityId: "mb-a~a@cartorio-a.test" } } }, "b"],
	], { "X-Mailflare-Resend-Key": CALLER_KEY });
	const submission = response.json.methodResponses.find(([, , id]) => id === "b")[1];
	assert.ok(submission.created?.s1, response.text);
	const sends = sent.filter((call) => /\/emails(\?|$)/.test(call.url));
	assert.equal(sends.length, 1);
	assert.equal(sends[0].authorization, `Bearer ${CALLER_KEY}`);
	assert.ok(!response.text.includes(CALLER_KEY));
	const tables = f.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'messages_fts%'").all();
	const stored = tables.map(({ name }) => JSON.stringify(f.sql.prepare(`SELECT * FROM "${name}"`).all())).join("\n");
	assert.match(stored, /destino@fora\.test/, "as tabelas foram lidas");
	assert.ok(!stored.includes(CALLER_KEY), "a chave não está em nenhuma tabela");

	const semCabecalho = await f.call("a", [
		["Email/set", { accountId: "user-a", create: { d2: { mailboxIds: { "mb-a~drafts": true }, from: [{ email: "a@cartorio-a.test" }], to: [{ email: "destino@fora.test" }], subject: "Oi 2", bodyValues: { b: { value: "Corpo" } }, textBody: [{ partId: "b", type: "text/plain" }] } } }, "a"],
		["EmailSubmission/set", { accountId: "user-a", create: { s2: { emailId: "#d2", identityId: "mb-a~a@cartorio-a.test" } } }, "b"],
	]);
	assert.ok(semCabecalho.json.methodResponses.find(([, , id]) => id === "b")[1].created?.s2, semCabecalho.text);
	const all = sent.filter((call) => /\/emails(\?|$)/.test(call.url));
	assert.equal(all.length, 2);
	assert.equal(all[1].authorization, `Bearer ${INSTALL_KEY}`, "o pedido seguinte, sem cabeçalho, não herda a chave");
});

// Bucket em memória, para o upload de verdade pela entrada HTTP.
function memoryBucket() {
	const objects = new Map();
	const read = (key) => {
		const found = objects.get(key);
		if (!found) return null;
		return { ...found.options, size: found.bytes.byteLength, body: new Response(found.bytes).body, arrayBuffer: async () => found.bytes.slice().buffer };
	};
	return {
		put: async (key, value, options = {}) => { objects.set(key, { bytes: new Uint8Array(await new Response(value).arrayBuffer()), options }); },
		get: async (key) => read(key),
		head: async (key) => read(key),
		delete: async (keys) => { for (const key of [keys].flat()) objects.delete(key); },
	};
}

async function attachmentFixture(t) {
	const f = await fixture(t);
	f.env.BUCKET = memoryBucket();
	const bodies = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		if (/\/emails(\?|$)/.test(String(url))) bodies.push(JSON.parse(String(init.body)));
		return new Response(JSON.stringify({ id: "resend-id-1" }), { status: 200, headers: { "content-type": "application/json" } });
	};
	t.after(() => { globalThis.fetch = realFetch; });
	const send = async (actor, attachments) => {
		const response = await f.call(actor, [
			["Email/set", { accountId: `user-${actor}`, create: { d1: { mailboxIds: { [`mb-${actor}~drafts`]: true }, from: [{ email: `${actor}@cartorio-${actor}.test` }], to: [{ email: "destino@fora.test" }], subject: "Com anexo", bodyValues: { b: { value: "Corpo" } }, textBody: [{ partId: "b", type: "text/plain" }], attachments } } }, "a"],
			["EmailSubmission/set", { accountId: `user-${actor}`, create: { s1: { emailId: "#d1", identityId: `mb-${actor}~${actor}@cartorio-${actor}.test` } } }, "b"],
		]);
		const by = (wanted) => response.json.methodResponses.find(([, , id]) => id === wanted)[1];
		return { draft: by("a"), submission: by("b"), text: response.text };
	};
	const upload = async (key, account, body, type) => {
		const response = await handleJmapRequest(new Request(`https://mail.test/jmap/upload/${account}`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": type }, body }), f.env);
		return { status: response.status, json: await response.json() };
	};
	const issue = async (actor) => {
		const issued = await generateApiKey();
		f.sql.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES (?, ?, 'upload', ?, ?, ?, ?, 1)")
			.run(`key-up-${actor}`, `user-${actor}`, issued.prefix, issued.hash, issued.sha256, JSON.stringify(["jmap"]));
		return issued.fullKey;
	};
	return { ...f, bodies, send, upload, issue };
}

test("anexo subido pela entrada HTTP sai no envio, inclusive a imagem embutida", async (t) => {
	const f = await attachmentFixture(t);
	const key = await f.issue("a");
	const pdf = await f.upload(key, "user-a", "conteudo-do-pdf", "application/pdf");
	const image = await f.upload(key, "user-a", "imagem", "image/png");
	assert.equal(pdf.status, 201);
	assert.equal(pdf.json.size, 15);
	const result = await f.send("a", [
		{ blobId: pdf.json.blobId, name: "certidao.pdf", type: "application/pdf", disposition: "attachment" },
		{ blobId: image.json.blobId, name: "imagem-1.png", type: "image/png", disposition: "inline", cid: "imagem-1.png" },
	]);
	assert.ok(result.submission.created?.s1, result.text);
	assert.equal(f.bodies.length, 1);
	const [first, second] = f.bodies[0].attachments;
	assert.equal(first.filename, "certidao.pdf");
	assert.equal(Buffer.from(first.content, "base64").toString(), "conteudo-do-pdf");
	assert.equal(first.content_id, undefined);
	assert.equal(second.content_id, "imagem-1.png");
});

test("arquivo que não existe, ou que é do outro Cartório, recusa o envio em vez de sair sem o anexo", async (t) => {
	const f = await attachmentFixture(t);
	const ofB = await f.upload(await f.issue("b"), "user-b", "segredo-do-b", "text/plain");
	assert.equal(ofB.status, 201);
	const ofA = await f.upload(await f.issue("a"), "user-a", "do-a", "text/plain");
	const before = snapshot(f.sql);
	for (const blobId of ["up~nao-existe", ofB.json.blobId, "msg~msg-b", "sem-separador", undefined]) {
		const result = await f.send("a", [{ blobId: ofA.json.blobId, name: "ok.txt" }, { blobId, name: "falta.txt" }]);
		assert.equal(result.draft.notCreated?.d1?.type, "blobNotFound", String(blobId));
		assert.deepEqual(result.draft.notCreated.d1.notFound, [blobId ?? ""]);
		assert.ok(result.submission.notCreated?.s1, result.text);
		assert.ok(!result.text.includes("segredo-do-b"));
	}
	assert.equal(f.bodies.length, 0, "nada saiu para o Resend");
	assert.equal(snapshot(f.sql), before, "nenhum rascunho ficou");
	// Controle positivo: só o arquivo próprio envia.
	assert.ok((await f.send("a", [{ blobId: ofA.json.blobId, name: "ok.txt" }])).submission.created?.s1);
	assert.equal(f.bodies.length, 1);
});

test("lista de anexos acima do limite é recusada durante a leitura, sem ler o resto", async (t) => {
	const f = await attachmentFixture(t);
	const key = await f.issue("a");
	const big = await f.upload(key, "user-a", new Uint8Array(10 * 1024 * 1024), "application/octet-stream");
	const small = await f.upload(key, "user-a", "ok", "text/plain");
	const reads = [];
	const get = f.env.BUCKET.get;
	f.env.BUCKET.get = async (objectKey) => { reads.push(objectKey); return get(objectKey); };
	const cite = (blob, count) => Array.from({ length: count }, (_, index) => ({ blobId: blob.json.blobId, name: `${index}.bin` }));

	const many = await f.send("a", cite(small, 11));
	assert.equal(many.draft.notCreated?.d1?.type, "tooLarge", many.text);
	assert.equal(reads.length, 0, "quantidade demais: nada foi lido");

	const heavy = await f.send("a", cite(big, 10));
	assert.equal(heavy.draft.notCreated?.d1?.type, "tooLarge", heavy.text);
	assert.equal(reads.length, 3, "parou no terceiro arquivo de 10 MiB");
	assert.equal(f.bodies.length, 0);

	assert.ok((await f.send("a", cite(small, 10))).submission.created?.s1, "dentro do limite envia");
});
