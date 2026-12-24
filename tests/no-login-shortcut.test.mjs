import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-no-shortcut-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `export { verifyTurnstileToken } from "./src/lib/auth/turnstile";`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
});
const { verifyTurnstileToken } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);
const request = new Request("https://mail.exemplo.test/api/auth/login");

test("sem chave do Turnstile a verificação falha, com ou sem token", async () => {
	assert.equal(await verifyTurnstileToken({}, request, "token-qualquer"), false);
	assert.equal(await verifyTurnstileToken({ TURNSTILE_SECRET_KEY: "   " }, request, "token-qualquer"), false);
	assert.equal(await verifyTurnstileToken({}, request, undefined), false);
});

test("com chave e sem token a verificação falha antes de chamar a rede", async () => {
	const original = globalThis.fetch;
	let chamadas = 0;
	globalThis.fetch = async () => { chamadas++; return new Response("{}"); };
	try {
		assert.equal(await verifyTurnstileToken({ TURNSTILE_SECRET_KEY: "chave-ficticia" }, request, ""), false);
		assert.equal(chamadas, 0);
	} finally {
		globalThis.fetch = original;
	}
});

test("com chave e resposta de sucesso do Turnstile a verificação passa", async () => {
	const original = globalThis.fetch;
	globalThis.fetch = async () => new Response(JSON.stringify({ success: true }));
	try {
		assert.equal(await verifyTurnstileToken({ TURNSTILE_SECRET_KEY: "chave-ficticia" }, request, "tok"), true);
	} finally {
		globalThis.fetch = original;
	}
});

function arquivos(dir) {
	return readdirSync(dir).flatMap((nome) => {
		const caminho = join(dir, nome);
		return statSync(caminho).isDirectory() ? arquivos(caminho) : [caminho];
	});
}

test("a rota de seed e a conta de demonstração fixa não existem no código", () => {
	assert.equal(existsSync(join(root, "src/app/api/seed")), false, "src/app/api/seed voltou");
	const fontes = arquivos(join(root, "src")).filter((f) => /\.(ts|tsx)$/.test(f));
	assert.ok(fontes.length > 100, "sanidade: o teste precisa enxergar o código");
	const achados = fontes.filter((f) => /demoCredentials|ensureDemoUser|seedDemoData|\/api\/seed/.test(readFileSync(f, "utf8")));
	assert.deepEqual(achados, []);
});
