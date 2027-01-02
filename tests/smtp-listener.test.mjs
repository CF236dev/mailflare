import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import dns from "node:dns";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import nodemailer from "nodemailer";

// Recebimento direto por SMTP, com as bibliotecas de verdade (smtp-server e mailauth) e DNS fictício:
// a troca de versão de uma delas não pode mudar o que é aceito nem o resultado de SPF, DKIM e DMARC.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-smtp-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: { smtp: join(root, "server/runtime/smtp.ts"), local: join(root, "server/runtime/smtp-local.ts"), database: join(root, "server/runtime/sqlite-database.ts"), migrate: join(root, "server/runtime/migrate.ts") },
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
const { startSmtpListener } = await load("smtp");
const { localSmtpBackend } = await load("local");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const pair = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const RECORDS = {
	"fora.test": "v=spf1 ip4:127.0.0.1 -all",
	"s1._domainkey.fora.test": `v=DKIM1; k=rsa; p=${pair.publicKey.toString("base64")}`,
	"_dmarc.fora.test": "v=DMARC1; p=reject",
};

async function fixture(t) {
	const fake = async (name, type) => {
		if (type === "TXT" && RECORDS[name]) return [[RECORDS[name]]];
		throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
	};
	t.mock.method(dns.promises, "resolve", fake);
	for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('user-a', 'a@cartorio-a.test', 'Usuario A', 'x', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('dom-a', 'user-a', 'cartorio-a.test', 'zone-a', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb-a', 'user-a', 'dom-a', 'a', 1);
	`);
	const queued = [];
	const stored = [];
	const env = { DB: database, INBOUND_WEBHOOK_SECRET: "ficticio", BUCKET: { put: async (key) => void stored.push(key) }, INBOUND_QUEUE: { send: async (body) => void queued.push(body) } };
	const server = startSmtpListener(localSmtpBackend(env, { sendRaw: async () => false }), { port: 0, host: "127.0.0.1", maxSize: 20_000, hostname: "mx.cartorio-a.test", tls: null });
	await once(server.server, "listening");
	t.after(() => new Promise((done) => server.close(done)));
	const send = (message, dkim) => nodemailer.createTransport({ host: "127.0.0.1", port: server.server.address().port, secure: false, ignoreTLS: true, name: "fora.test", ...(dkim ? { dkim } : {}) })
		.sendMail({ from: "x@fora.test", to: "a@cartorio-a.test", subject: "Teste", text: "corpo", ...message });
	return { queued, stored, send };
}
const DKIM = { domainName: "fora.test", keySelector: "s1", privateKey: pair.privateKey };

test("e-mail assinado entra com SPF, DKIM e DMARC conferidos", async (t) => {
	const f = await fixture(t);
	await f.send({}, DKIM);
	assert.equal(f.stored.length, 1);
	assert.deepEqual(f.queued[0].verdicts, { spf: "PASS", dkim: "PASS", dmarc: "PASS" });
});

test("remetente falso de domínio que não autoriza a origem sai com DMARC reprovado", async (t) => {
	const f = await fixture(t);
	RECORDS["fora.test"] = "v=spf1 -all";
	t.after(() => { RECORDS["fora.test"] = "v=spf1 ip4:127.0.0.1 -all"; });
	await f.send({});
	assert.equal(f.queued[0].verdicts.spf, "FAIL");
	assert.equal(f.queued[0].verdicts.dmarc, "FAIL");
});

test("o servidor não repassa e-mail de terceiro e recusa o que passa do tamanho", async (t) => {
	const f = await fixture(t);
	await assert.rejects(f.send({ to: "y@outro.test" }), (error) => error.responseCode === 550);
	await assert.rejects(f.send({ text: "x".repeat(40_000) }), (error) => error.responseCode === 552);
	assert.deepEqual([f.stored.length, f.queued.length], [0, 0]);
});
