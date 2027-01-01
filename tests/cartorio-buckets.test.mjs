import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Decisão do Valdiram de 26/12/2026: um bucket por Cartório, sem exceção. O armazenamento aqui é
// um S3 em memória atrás do cliente de verdade: o que se confere é o host (o bucket) de cada pedido.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-cartorio-buckets-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		storage: join(root, "src/lib/storage/index.ts"),
		buckets: join(root, "src/lib/storage/cartorio-buckets.ts"),
		intake: join(root, "src/lib/email/intake.ts"),
		inbound: join(root, "src/lib/email/inbound.ts"),
		recovery: join(root, "src/lib/email/inbound-recovery.ts"),
		sweeper: join(root, "src/lib/email/raw-sweeper.ts"),
		attachments: join(root, "src/lib/email/attachments.ts"),
		handler: join(root, "src/lib/jmap/handler.ts"),
		keys: join(root, "src/lib/api-keys.ts"),
		runtime: join(root, "server/runtime/env.ts"),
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
	packages: "external",
	logLevel: "silent",
});
const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const { withStorage } = await load("storage");
const { parseCartorioBuckets, mailObjectKey } = await load("buckets");
const { intakeIncomingMail } = await load("intake");
const { processInboundMessage, storeRawToR2 } = await load("inbound");
const { recoverUnprocessedInbound } = await load("recovery");
const { sweepOrphanedRawMail } = await load("sweeper");
const { copyMessageAttachments } = await load("attachments");
const { handleJmapRequest } = await load("handler");
const { generateApiKey } = await load("keys");
const { createNodeRuntime } = await load("runtime");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const MAP = JSON.stringify({ "mail-cartorio-a": ["cartorio-a.test", "a2.test"], "mail-cartorio-b": ["cartorio-b.test"] });
const S3 = { S3_BUCKET: "mail-sistema", S3_REGION: "auto", S3_ENDPOINT: "storage.test", S3_ACCESS_KEY_ID: "ficticia", S3_SECRET_ACCESS_KEY: "ficticia" };
const DAY = 86_400_000;

/** S3 em memória: `buckets` guarda bucket -> chave -> objeto. */
function memoryS3(t) {
	const buckets = new Map();
	const outside = [];
	const down = new Set();
	const restricted = new Set();
	const denied = () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (input, init = {}) => {
		const url = new URL(String(input.url ?? input));
		if (!url.host.endsWith(".storage.test")) { outside.push(url.host); return new Response("", { status: 404 }); }
		const name = url.host.slice(0, -".storage.test".length);
		if (down.has(name)) return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
		const objects = buckets.get(name) ?? buckets.set(name, new Map()).get(name);
		const key = decodeURIComponent(url.pathname.slice(1));
		const method = init.method ?? "GET";
		// What the service account of production may do: create and read under mailflare/, list that prefix, never replace or delete.
		// Without permission to list, a missing object also answers 403.
		if (restricted.has(name)) {
			const allowed = key ? key.startsWith("mailflare/") : (url.searchParams.get("prefix") ?? "").startsWith("mailflare/");
			if (!allowed || method === "DELETE" || (key && (method === "PUT") === objects.has(key))) return denied();
		}
		if (!key) {
			const found = [...objects].filter(([k]) => k.startsWith(url.searchParams.get("prefix") ?? ""));
			return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${found.map(([k, o]) => `<Contents><Key>${k}</Key><Size>${o.body.length}</Size><LastModified>${o.at.toISOString()}</LastModified></Contents>`).join("")}</ListBucketResult>`);
		}
		if (method === "PUT") {
			objects.set(key, { body: Buffer.from(await new Response(init.body).arrayBuffer()), headers: new Headers(init.headers), at: new Date() });
			return new Response("");
		}
		if (method === "DELETE") { objects.delete(key); return new Response(null, { status: 204 }); }
		const object = objects.get(key);
		if (!object) return new Response(null, { status: 404 });
		const headers = { "last-modified": object.at.toUTCString(), "content-length": String(object.body.length) };
		object.headers.forEach((value, header) => { if (/^x-amz-meta-|^content-type$/.test(header)) headers[header] = value; });
		return new Response(method === "HEAD" ? null : object.body, { headers });
	};
	t.after(() => { globalThis.fetch = realFetch; });
	return { buckets, down, restricted, outside, keys: (name) => [...(buckets.get(name)?.keys() ?? [])].sort() };
}

async function fixture(t, extra = {}) {
	const s3 = memoryS3(t);
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	const keys = {};
	for (const [id, host] of [["a", "cartorio-a.test"], ["b", "cartorio-b.test"], ["c", "sem-bucket.test"]]) {
		sql.exec(`
			INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('user-${id}', '${id}@${host}', 'Usuario', 'x', 'user', 1);
			INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('dom-${id}', 'user-${id}', '${host}', 'zone-${id}', 'active', 1);
			INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb-${id}', 'user-${id}', 'dom-${id}', '${id}', 1);
		`);
		const issued = await generateApiKey();
		sql.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES (?, ?, 'teste', ?, ?, ?, ?, 1)")
			.run(`key-${id}`, `user-${id}`, issued.prefix, issued.hash, issued.sha256, JSON.stringify(["jmap"]));
		keys[id] = issued.fullKey;
	}
	const queued = [];
	const env = withStorage({ DB: database, MAILFLARE_RUNTIME: "node", ...S3, S3_CARTORIO_BUCKETS: MAP, INBOUND_WEBHOOK_SECRET: "ficticio", INBOUND_QUEUE: { send: async (body) => void queued.push(body) }, OUTBOUND_QUEUE: { send: async () => {} }, ...extra });
	for (const method of ["error", "warn", "info"]) t.mock.method(console, method, () => {});
	const jmap = (actor, path, init = {}) => handleJmapRequest(new Request(`https://mail.test${path}`, { ...init, headers: { Authorization: `Bearer ${keys[actor]}`, ...init.headers } }), env);
	return { s3, sql, env, queued, jmap };
}

const mime = (to) => new TextEncoder().encode([
	"From: fora@fora.test", `To: ${to}`, "Subject: Teste", `Message-ID: <${to}>`, "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="x"', "",
	"--x", "Content-Type: text/plain", "", "corpo", "--x", "Content-Type: application/pdf", 'Content-Disposition: attachment; filename="ato.pdf"', "Content-Transfer-Encoding: base64", "", "JVBERi0=", "--x--", "",
].join("\r\n")).buffer;
const receive = (f, to) => intakeIncomingMail(f.env, { from: "fora@fora.test", to, raw: mime(to), headers: {} }, {});
const everyKeyBelongsTo = (f, bucket, domain) => assert.ok(f.s3.keys(bucket).every((key) => key.startsWith(`mailflare/d/${domain}/`)), f.s3.keys(bucket).join());

test("o mapa errado é recusado, e o certo aceita vários domínios do mesmo Cartório", () => {
	const parse = (value) => parseCartorioBuckets({ S3_CARTORIO_BUCKETS: value });
	assert.equal(parse(MAP).get("a2.test"), "mail-cartorio-a");
	for (const bad of ["{", "[]", "{}", "null", '{"b":["a.test"]}', '{"bucket-a":[]}', '{"bucket-a":"a.test"}', '{"bucket-a":["A.test"]}', '{"bucket-a":["../x"]}', '{"bucket-a":["a.test"],"bucket-b":["a.test"]}']) assert.throws(() => parse(bad), /S3_CARTORIO_BUCKETS/, bad);
	assert.throws(() => withStorage({ ...S3, S3_CARTORIO_BUCKETS: '{"mail-sistema":["a.test"]}' }), /system bucket/);
	assert.throws(() => withStorage({ S3_CARTORIO_BUCKETS: MAP }), /needs the S3_/);
	assert.equal(mailObjectKey({}, "a.test", "inbound/x"), "inbound/x", "sem o mapa a chave não muda");
});

test("o servidor lê S3_ENDPOINT e não sobe com armazenamento externo sem o mapa", (t) => {
	const vars = { ...S3, DATA_DIR: join(outDir, "data"), S3_CARTORIO_BUCKETS: "" };
	const before = { ...process.env };
	t.after(() => { process.env = before; });
	Object.assign(process.env, vars);
	assert.throws(() => createNodeRuntime(), /Set S3_CARTORIO_BUCKETS/);
	process.env.S3_CARTORIO_BUCKETS = MAP;
	process.env.INBOUND_REQUIRE_SIGNED_HEADERS = "1";
	const { env, database } = createNodeRuntime();
	t.after(() => database?.db.close());
	assert.equal(env.S3_ENDPOINT, "storage.test");
	assert.equal(env.INBOUND_REQUIRE_SIGNED_HEADERS, "1", "sem isto o modo Node aceita entrega assinada no formato antigo, que pode ser repetida");
});

test("e-mail e anexo de cada Cartório ficam só no bucket dele", async (t) => {
	const f = await fixture(t);
	await receive(f, "a@cartorio-a.test");
	await receive(f, "b@cartorio-b.test");
	for (const payload of f.queued) await processInboundMessage(f.env, payload);
	assert.equal(f.s3.keys("mail-cartorio-a").length, 2);
	assert.equal(f.s3.keys("mail-cartorio-b").length, 2);
	everyKeyBelongsTo(f, "mail-cartorio-a", "cartorio-a.test");
	everyKeyBelongsTo(f, "mail-cartorio-b", "cartorio-b.test");
	assert.deepEqual(f.s3.keys("mail-sistema"), []);
	assert.equal(f.sql.prepare("SELECT count(*) AS n FROM message_attachments").get().n, 2);

	const [a, b] = ["mb-a", "mb-b"].map((id) => f.sql.prepare("SELECT id FROM messages WHERE mailbox_id = ?").get(id).id);
	await copyMessageAttachments(f.env, a, b);
	assert.equal(f.s3.keys("mail-cartorio-b").length, 3, "a cópia vai para o bucket de quem recebe");
	everyKeyBelongsTo(f, "mail-cartorio-b", "cartorio-b.test");
});

test("receber e-mail não consulta o gravatar.com sobre quem escreveu", async (t) => {
	const f = await fixture(t);
	await receive(f, "a@cartorio-a.test");
	await processInboundMessage(f.env, f.queued[0]);
	assert.equal(f.sql.prepare("SELECT count(*) AS n FROM contacts").get().n, 1, "o contato foi criado");
	assert.ok(!f.s3.outside.includes("gravatar.com"), f.s3.outside.join());
});

test("a entrada de e-mail do Workers também escolhe o bucket pelo domínio", async (t) => {
	const f = await fixture(t);
	assert.match(await storeRawToR2(f.env, "fora@fora.test", "b@cartorio-b.test", mime("b@cartorio-b.test")), /^mailflare\/d\/cartorio-b\.test\/inbound\//);
	assert.equal(f.s3.keys("mail-cartorio-b").length, 1);
	await assert.rejects(storeRawToR2(f.env, "fora@fora.test", "c@sem-bucket.test", mime("c@sem-bucket.test")), /no bucket/);
});

test("domínio sem bucket é recusado, e nada é gravado em outro lugar", async (t) => {
	const f = await fixture(t);
	await assert.rejects(receive(f, "c@sem-bucket.test"), /no bucket/);
	await assert.rejects(receive(f, "x@desconhecido.test"), /no bucket/);
	assert.equal(f.queued.length, 0);
	assert.equal([...f.s3.buckets.values()].reduce((n, objects) => n + objects.size, 0), 0);
	await assert.rejects(f.jmap("c", "/jmap/upload/user-c", { method: "POST", body: "x" }));
});

test("objeto sem Cartório só entra no bucket do sistema se for da lista fixa", async (t) => {
	const f = await fixture(t);
	await f.env.BUCKET.put("config/signing-secret", "x");
	assert.deepEqual(f.s3.keys("mail-sistema"), ["config/signing-secret"]);
	for (const key of ["inbound/x.eml", "attachments/m/a/f", "drafts/x.eml", "jmap-uploads/u/x", "backups/database/x.json", "mailflare/d/sem-bucket.test/inbound/x", "mailflare/d//x", "d/cartorio-a.test/inbound/x", "avatars/x"]) {
		await assert.rejects(f.env.BUCKET.put(key, "x"), /no Cartório bucket/, key);
		await assert.rejects(f.env.BUCKET.get(key), /no Cartório bucket/, key);
	}
	await assert.rejects(f.env.BUCKET.list({}), /no Cartório bucket/);
});

test("arquivo e rascunho pelo JMAP ficam no bucket do Cartório da chave", async (t) => {
	const f = await fixture(t);
	const uploaded = await f.jmap("a", "/jmap/upload/user-a", { method: "POST", body: mime("destino@fora.test"), headers: { "content-type": "message/rfc822" } });
	assert.equal(uploaded.status, 201);
	const { blobId } = await uploaded.json();
	assert.match(f.s3.keys("mail-cartorio-a").join(), /^mailflare\/d\/cartorio-a\.test\/jmap-uploads\//);
	const read = (actor) => f.jmap(actor, `/jmap/download/user-${actor}/${blobId}/x?type=text/plain`);
	assert.equal((await read("a")).status, 200);
	assert.equal((await read("b")).status, 404, "o outro Cartório não acha o arquivo");

	const draft = new TextEncoder().encode("From: a@cartorio-a.test\r\nTo: x@fora.test\r\nSubject: R\r\nMessage-ID: <r@a>\r\n\r\ncorpo\r\n");
	const second = await (await f.jmap("a", "/jmap/upload/user-a", { method: "POST", body: draft })).json();
	const response = await f.jmap("a", "/jmap/api", { method: "POST", body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [["Email/import", { accountId: "user-a", emails: { e: { blobId: second.blobId, mailboxIds: { "mb-a~drafts": true }, keywords: { $draft: true } } } }, "x"]] }) });
	const [, result] = (await response.json()).methodResponses[0];
	assert.ok(result.created?.e?.id, JSON.stringify(result));
	assert.ok(f.s3.keys("mail-cartorio-a").some((key) => key.startsWith("mailflare/d/cartorio-a.test/drafts/")));
	everyKeyBelongsTo(f, "mail-cartorio-a", "cartorio-a.test");
	assert.deepEqual([f.s3.keys("mail-cartorio-b"), f.s3.keys("mail-sistema")], [[], []]);
});

test("chave que alcança dois Cartórios não envia arquivo", async (t) => {
	const f = await fixture(t);
	f.sql.exec("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb-x', 'user-a', 'dom-b', 'x', 1)");
	await assert.rejects(f.jmap("a", "/jmap/upload/user-a", { method: "POST", body: "x" }), /single Cartório/);
	assert.equal(f.s3.keys("mail-cartorio-a").length + f.s3.keys("mail-cartorio-b").length, 0);
});

test("a recuperação e a varredura passam por todos os buckets, mesmo com um fora", async (t) => {
	const f = await fixture(t);
	await receive(f, "a@cartorio-a.test");
	await receive(f, "b@cartorio-b.test");
	f.s3.down.add("mail-cartorio-a");
	const later = new Date(Date.now() + DAY);
	const partial = await recoverUnprocessedInbound(f.env, later);
	assert.equal(partial.recovered, 1);
	assert.ok(partial.failed >= 1);
	assert.equal(f.sql.prepare("SELECT mailbox_id FROM messages").get().mailbox_id, "mb-b");
	f.s3.down.clear();
	assert.deepEqual(await recoverUnprocessedInbound(f.env, later), { recovered: 1, failed: 0, skipped: 0 });

	for (const domain of ["cartorio-a.test", "cartorio-b.test"]) await f.env.BUCKET.put(`mailflare/d/${domain}/inbound/orfao.eml`, "x");
	assert.equal(await sweepOrphanedRawMail(f.env, new Date(Date.now() + 8 * DAY)), 2);
	assert.ok(![...f.s3.keys("mail-cartorio-a"), ...f.s3.keys("mail-cartorio-b")].some((key) => key.includes("orfao")));
});

test("com a conta de produção, que só cria e lê em mailflare/, o e-mail entra, repete e é recuperado", async (t) => {
	const f = await fixture(t);
	f.s3.restricted.add("mail-cartorio-a");
	await receive(f, "a@cartorio-a.test");
	await receive(f, "a@cartorio-a.test");
	assert.equal(f.queued.length, 2, "o reenvio do mesmo e-mail é aceito, sem devolver erro a quem mandou");
	await processInboundMessage(f.env, f.queued[0]);
	await processInboundMessage(f.env, f.queued[1]);
	assert.equal(f.sql.prepare("SELECT count(*) AS n FROM messages").get().n, 1, "e não vira duas mensagens");
	assert.deepEqual(await recoverUnprocessedInbound(f.env, new Date(Date.now() + DAY)), { recovered: 0, failed: 0, skipped: 0 });
	const [key] = f.s3.keys("mail-cartorio-a");
	await f.env.BUCKET.delete(key);
	assert.ok(f.s3.keys("mail-cartorio-a").includes(key), "apagar não tem efeito nem derruba quem chamou");
	await assert.rejects(f.env.BUCKET.put(key, "outro conteúdo"), "trocar o conteúdo segue recusado");
});

test("mailbox-create recusa o domínio sem bucket antes de tocar no banco", () => {
	const run = spawnSync(process.execPath, ["scripts/run-ts.mjs", "scripts/mailbox-create.ts", "c@sem-bucket.test"], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, DATABASE_URL: `file:${join(outDir, "x.db")}`, MAILFLARE_DB_DIALECT: "sqlite", MAILBOX_JMAP_KEY: `ep_${"a".repeat(40)}`, S3_CARTORIO_BUCKETS: MAP } });
	assert.equal(run.status, 1);
	assert.match(run.stderr, /This domain has no bucket/);
});
