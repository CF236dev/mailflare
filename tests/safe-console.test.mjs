import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { format } from "node:util";
import { build } from "esbuild";

// O log do servidor não leva corpo, endereço nem chave. O erro de consulta do drizzle traz o SQL e os
// valores na mensagem, e qualquer console.error com o erro inteiro os gravaria.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-safe-console-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	entryPoints: { console: join(root, "server/runtime/safe-console.ts"), database: join(root, "server/runtime/sqlite-database.ts"), db: join(root, "src/db/index.ts") },
	outdir: outDir, outExtension: { ".js": ".mjs" }, bundle: true, splitting: true, platform: "node", format: "esm", target: "node22",
	tsconfig: join(root, "tsconfig.json"), external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*", "cloudflare:workers"], logLevel: "silent",
});
const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const { installSafeConsole } = await load("console");
const { SqliteDatabase } = await load("database");
const { getDb } = await load("db");
const { sql } = await import("drizzle-orm");

const BODY = "corpo-sigiloso-do-ato";

function captured() {
	const lines = [];
	const write = (...args) => void lines.push(format(...args));
	const target = { debug: write, log: write, info: write, warn: write, error: write };
	installSafeConsole(target);
	return { target, text: () => lines.join("\n") };
}

async function queryError(t) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	try {
		await getDb({ DB: database }).run(sql`INSERT INTO tabela_que_falta (corpo) VALUES (${BODY})`);
	} catch (error) {
		return error;
	}
	assert.fail("a consulta deveria falhar");
}

test("erro de consulta real sai sem SQL nem valores, em qualquer forma de log", async (t) => {
	const error = await queryError(t);
	assert.ok(format(error).includes(BODY), "sem a proteção, o valor apareceria");
	const log = captured();
	log.target.error("Falhou", error);
	log.target.error(error);
	log.target.warn("Falhou", { userId: "u1", error });
	log.target.error([error]);
	log.target.error(`Uncaught ${error.stack}`);
	assert.ok(!log.text().includes(BODY), log.text());
	assert.ok(!log.text().includes("INSERT INTO"));
	assert.match(log.text(), /no such table: tabela_que_falta/, "a causa continua no log");
	assert.match(log.text(), /userId: 'u1'/);
});

test("texto comum e objeto comum passam sem mudança", () => {
	const log = captured();
	log.target.info("Mailflare listening", { port: 3000 }, 7, null);
	assert.equal(log.text(), "Mailflare listening { port: 3000 } 7 null");
});

test("o servidor instala a proteção antes de qualquer outra coisa", () => {
	assert.match(readFileSync(join(root, "server/index.ts"), "utf8"), /async function main\(\) \{\s+installSafeConsole\(\);/);
});

test("nenhum log do servidor cita endereço nem imprime a entrada da licença", () => {
	const files = ["src/lib", "server", "src/app/api"].flatMap((dir) => readdirSync(join(root, dir), { recursive: true }).filter((name) => name.endsWith(".ts")).map((name) => join(dir, name)));
	files.push("worker.ts");
	assert.ok(files.length > 200, "a varredura achou os arquivos");
	const bad = [];
	for (const file of files) {
		readFileSync(join(root, file), "utf8").split("\n").forEach((line, index) => {
			const call = line.match(/console\.(?:debug|log|info|warn|error)\((.*)/)?.[1];
			if (call && /\$\{(?:to|from|destination|[\w.]*\.(?:to|from|address|email|forwardTo|subject))\}|^input\)|^'response'/.test(call)) bad.push(`${file}:${index + 1}`);
		});
	}
	assert.deepEqual(bad, []);
});
