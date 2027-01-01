import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Rota de saúde: responde só ok ou fail, sem login e sem abrir nada. O motivo da falha vai só ao log.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-health-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		health: join(root, "src/lib/health.ts"),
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
const { healthResponse, isHealthy } = await load("health");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

function fixture(t, { head = async () => null } = {}) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => { try { database.db.close(); } catch {} });
	const lines = [];
	const real = console.error;
	console.error = (...args) => void lines.push(args.join(" "));
	t.after(() => { console.error = real; });
	return { env: { DB: database, BUCKET: { head } }, database, lines };
}

test("banco e bucket respondendo: 200 e só o campo status", async (t) => {
	const f = fixture(t);
	const response = await healthResponse(f.env);
	assert.equal(response.status, 200);
	assert.equal(await response.text(), '{"status":"ok"}');
	assert.equal(response.headers.get("Cache-Control"), "no-store");
});

test("banco fora: 503, sem o motivo na resposta e com o motivo no log", async (t) => {
	const f = fixture(t);
	f.database.db.close();
	const response = await healthResponse(f.env);
	assert.equal(response.status, 503);
	assert.equal(await response.text(), '{"status":"fail"}');
	assert.match(f.lines.join("\n"), /Health check failed: database/);
});

test("bucket fora: 503, e o nome do bucket não aparece na resposta", async (t) => {
	const f = fixture(t, { head: async () => { throw new Error("403 no bucket-secreto"); } });
	const response = await healthResponse(f.env);
	assert.equal(response.status, 503);
	assert.equal(await response.text(), '{"status":"fail"}');
	assert.match(f.lines.join("\n"), /Health check failed: storage/);
});

test("bucket que não responde não prende a rota", async (t) => {
	const f = fixture(t, { head: () => new Promise(() => {}) });
	const started = Date.now();
	assert.equal((await healthResponse(f.env)).status, 503);
	assert.ok(Date.now() - started < 4500, "respondeu dentro do prazo");
});

test("chamadas em série reusam o resultado por 10 segundos", async (t) => {
	let calls = 0;
	const f = fixture(t, { head: async () => { calls += 1; return null; } });
	const now = Date.now();
	await Promise.all(Array.from({ length: 50 }, () => isHealthy(f.env, now)));
	assert.equal(calls, 1);
	await isHealthy(f.env, now + 10_001);
	assert.equal(calls, 2);
});
