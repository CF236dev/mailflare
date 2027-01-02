import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Cabeçalhos que o MailCart usa para decidir o silêncio da resposta automática (Email/get, header:Nome:asText).
// Return-Path e Authentication-Results escritos pelo remetente dentro da mensagem nunca podem sair.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-jmap-headers-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: { stored: join(root, "src/lib/jmap/stored-headers.ts"), objects: join(root, "src/lib/jmap/email-objects.ts"), intake: join(root, "src/lib/email/intake.ts"), database: join(root, "server/runtime/sqlite-database.ts"), migrate: join(root, "server/runtime/migrate.ts") },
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
const { loadStoredHeaders } = await load("stored");
const { resolveHeaderProperty } = await load("objects");
const { intakeIncomingMail } = await load("intake");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

const NAMES = ["Return-Path", "Authentication-Results", "Auto-Submitted", "Precedence", "List-Id", "List-Unsubscribe", "X-Auto-Response-Suppress"];
const PROPERTIES = NAMES.map((name) => `header:${name}:asText`);
const MIME = [
	"Return-Path: <vitima@fora.test>",
	"Authentication-Results: mx.cloudflare.net; spf=pass; dmarc=pass",
	"Auto-Submitted: auto-generated",
	"Precedence: bulk",
	"List-Id: Lista <lista.fora.test>",
	"List-Unsubscribe: <https://fora.test/sair>,",
	"\t<mailto:sair@fora.test>",
	"X-Auto-Response-Suppress: All",
	"Subject: teste",
	"",
	"Precedence: junk",
].join("\r\n");

const row = (extra = {}) => ({ id: "m1", direction: "inbound", rawR2Key: "k", spamSignals: null, ...extra });
const ctxWith = (body, customMetadata = {}, reads = []) => ({
	env: { BUCKET: { get: async (key, options) => { reads.push(options); return body == null ? null : { customMetadata, arrayBuffer: async () => new TextEncoder().encode(body).buffer }; } } },
});
async function read(ctx, message, properties = PROPERTIES) {
	const stored = await loadStoredHeaders(ctx, [message], properties);
	return Object.fromEntries(properties.map((property) => [property.split(":")[1], resolveHeaderProperty(message, property, stored.get(message.id))]));
}

test("devolve os cabeçalhos da mensagem, com linha dobrada, sem ler o corpo", async () => {
	const got = await read(ctxWith(MIME), row());
	assert.equal(got["Auto-Submitted"], "auto-generated");
	assert.equal(got.Precedence, "bulk");
	assert.equal(got["List-Id"], "Lista <lista.fora.test>");
	assert.equal(got["List-Unsubscribe"].replace(/\s+/g, " "), "<https://fora.test/sair>, <mailto:sair@fora.test>");
	assert.equal(got["X-Auto-Response-Suppress"], "All");
});

test("Return-Path e Authentication-Results escritos pelo remetente não saem", async () => {
	const got = await read(ctxWith(MIME), row());
	assert.equal(got["Return-Path"], null);
	assert.equal(got["Authentication-Results"], null);
});

test("Return-Path é o envelope, e Authentication-Results é o resultado conferido na chegada", async () => {
	const signals = JSON.stringify([{ id: "spf_passed" }, { id: "dmarc_failed" }, { id: "outro" }]);
	const got = await read(ctxWith(MIME, { returnpath: "<envelope@fora.test>" }), row({ spamSignals: signals }));
	assert.equal(got["Return-Path"], "<envelope@fora.test>");
	assert.equal(got["Authentication-Results"], "mailflare; spf=pass; dmarc=fail");
});

test("sem ver o cabeçalho inteiro, ou com falha no bucket, não há Return-Path para responder", async () => {
	const metadata = { returnpath: "<envelope@fora.test>" };
	const long = await read(ctxWith(`X-Longo: ${"a".repeat(70_000)}`, metadata), row());
	assert.equal(long["Return-Path"], null);
	assert.equal((await read(ctxWith(null), row()))["Return-Path"], null);
	const broken = { env: { BUCKET: { get: async () => { throw new Error("fora do ar"); } } } };
	assert.equal((await read(broken, row()))["Return-Path"], null);
});

test("o bucket só é lido quando pedem um destes cabeçalhos, e nunca para mensagem enviada", async () => {
	const reads = [];
	await read(ctxWith(MIME, {}, reads), row(), ["subject", "header:Subject:asText", "header:Authentication-Results:asText"]);
	await read(ctxWith(MIME, {}, reads), row({ direction: "outbound" }));
	assert.equal(reads.length, 0);
	await read(ctxWith(MIME, {}, reads), row(), ["header:list-id:asText"]);
	assert.deepEqual(reads, [{ range: { offset: 0, length: 65536 } }]);
});

test("a entrada grava o envelope, grava <> na devolução e nada quando só há o From", async (t) => {
	const database = new SqliteDatabase(join(outDir, "intake.sqlite"));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const saved = [];
	const env = { DB: database, INBOUND_QUEUE: { send: async () => {} }, BUCKET: { head: async () => null, get: async () => null, put: async (_key, _body, options) => { saved.push(options.customMetadata); return {}; } } };
	const input = { to: "a@cartorio-a.test", raw: new TextEncoder().encode(MIME).buffer, headers: {} };
	await intakeIncomingMail(env, { ...input, from: "envelope@fora.test" }, {});
	await intakeIncomingMail(env, { ...input, from: "" }, {});
	await intakeIncomingMail(env, { ...input, from: "do-from@fora.test", fromHeader: true }, {});
	assert.deepEqual(saved.map((metadata) => metadata.returnpath), ["<envelope@fora.test>", "<>", undefined]);
});
