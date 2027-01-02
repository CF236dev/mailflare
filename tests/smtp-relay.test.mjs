import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import dns from "node:dns";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import nodemailer from "nodemailer";

// Receptor da porta 25 entregando na rota /api/inbound de verdade, por HTTP local. Banco SQLite e DNS fictício.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-relay-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		smtp: join(root, "server/runtime/smtp.ts"), remote: join(root, "server/runtime/smtp-remote.ts"), route: join(root, "src/app/api/inbound/route.ts"),
		signature: join(root, "src/lib/email/intake-signature.ts"), database: join(root, "server/runtime/sqlite-database.ts"), migrate: join(root, "server/runtime/migrate.ts"),
	},
	outdir: outDir, outExtension: { ".js": ".mjs" }, bundle: true, splitting: true, platform: "node", format: "esm", target: "node22",
	tsconfig: join(root, "tsconfig.json"), external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*", "smtp-server", "mailauth", "postal-mime", "mimetext", "bcryptjs", "next/server.js"], logLevel: "silent",
	alias: { "cloudflare:workers": join(root, "server/runtime/cloudflare-workers.ts") },
	plugins: [{ name: "next-server", setup: (b) => b.onResolve({ filter: /^next\/server$/ }, () => ({ path: "next/server.js", external: true })) }],
	define: { "process.env.MAILFLARE_RUNTIME": '"node"' },
	banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const [{ startSmtpListener }, { remoteSmtpBackend }, { POST }, { signInboundV2 }, { SqliteDatabase }, { applyMigrations }] =
	await Promise.all(["smtp", "remote", "route", "signature", "database", "migrate"].map(load));

const SECRET = "ficticio";

async function fixture(t, { respond } = {}) {
	t.mock.method(dns.promises, "resolve", async (name, type) => {
		if (type === "TXT" && name === "fora.test") return [["v=spf1 -all"]];
		throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
	});
	for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('user-a', 'a@cartorio-a.test', 'Usuario A', 'x', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('dom-a', 'user-a', 'cartorio-a.test', 'zone-a', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb-a', 'user-a', 'dom-a', 'a', 1);
	`);
	const objects = new Map();
	const queued = [];
	globalThis.__mailflareNodeEnv = {
		DB: database, INBOUND_WEBHOOK_SECRET: SECRET, INBOUND_REQUIRE_SIGNED_HEADERS: "1",
		BUCKET: { put: async (key, value) => void objects.set(key, value), head: async (key) => (objects.has(key) ? {} : null), get: async () => null },
		INBOUND_QUEUE: { send: async (body) => void queued.push(body) },
	};
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	const requests = [];
	const http = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = Buffer.concat(chunks);
		requests.push({ headers: request.headers, body });
		const answer = respond ? respond() : await POST(new Request("http://localhost/api/inbound", { method: "POST", headers: request.headers, body }));
		response.writeHead(answer.status, { "Content-Type": "application/json" }).end(await answer.text());
	}).listen(0, "127.0.0.1");
	await once(http, "listening");
	t.after(() => http.close());
	const server = startSmtpListener(remoteSmtpBackend({ url: `http://127.0.0.1:${http.address().port}/`, secret: SECRET, domains: ["Cartorio-A.test "] }),
		{ port: 0, host: "127.0.0.1", maxSize: 50_000, hostname: "mx.cartorio-a.test", tls: null });
	await once(server.server, "listening");
	t.after(() => new Promise((done) => server.close(done)));
	const send = (message = {}) => nodemailer.createTransport({ host: "127.0.0.1", port: server.server.address().port, secure: false, ignoreTLS: true, name: "fora.test" })
		.sendMail({ from: "x@fora.test", to: "a@cartorio-a.test", subject: "Ofício nº 7", text: "corpo", ...message });
	const mail = () => [...objects.keys()].filter((key) => !key.startsWith("relay-seen/"));
	return { queued, objects, mail, requests, send };
}

const code = (value) => (error) => error.responseCode === value;

test("o e-mail chega à fila com o resultado de SPF e DMARC e com os cabeçalhos da mensagem", async (t) => {
	const f = await fixture(t);
	await f.send({ headers: { "Auto-Submitted": "auto-replied", "Authentication-Results": "mx.cloudflare.net; spf=pass" } });
	assert.equal(f.mail().length, 1);
	assert.equal(f.queued[0].verdicts.spf, "FAIL");
	assert.equal(f.queued[0].headers["auto-submitted"], "auto-replied");
	assert.equal(f.queued[0].headers["authentication-results"], undefined);
});

test("aviso de devolução, sem remetente de envelope, também entra", async (t) => {
	const f = await fixture(t);
	await f.send({ envelope: { from: "", to: "a@cartorio-a.test" } });
	assert.equal(f.queued.length, 1);
});

test("domínio de fora e endereço que não existe são recusados na hora, sem gravar", async (t) => {
	const f = await fixture(t);
	await assert.rejects(f.send({ to: "y@outro.test" }), code(550));
	assert.equal(f.requests.length, 0);
	await assert.rejects(f.send({ to: "ninguem@cartorio-a.test" }), code(550));
	assert.deepEqual([f.mail().length, f.queued.length], [0, 0]);
});

test("servidor fora do ar ou com erro pede nova tentativa, e nunca devolve o e-mail", async (t) => {
	for (const status of [401, 409, 500, 503]) {
		await t.test(String(status), async (t) => {
			const f = await fixture(t, { respond: () => new Response("{}", { status }) });
			await assert.rejects(f.send(), code(451));
		});
	}
	await t.test("resposta sem confirmação", async (t) => {
		const f = await fixture(t, { respond: () => Response.json({ action: "forward" }) });
		await assert.rejects(f.send(), code(451));
	});
});

test("trocar, tirar ou acrescentar o resultado da conferência invalida a assinatura", async (t) => {
	const f = await fixture(t);
	await f.send();
	const [{ headers, body }] = f.requests;
	f.objects.clear();
	const post = (change) => {
		const copy = new Headers(headers);
		change(copy);
		return POST(new Request("http://localhost/api/inbound", { method: "POST", headers: copy, body }));
	};
	assert.equal((await post((h) => h.set("x-mailflare-trace", '{"verdicts":{"spf":"PASS"}}'))).status, 401);
	assert.equal((await post((h) => h.delete("x-mailflare-trace"))).status, 401);
	assert.equal((await post(() => {})).status, 200);

	// Entrega sem o resultado, como a do Worker da Cloudflare, não ganha um depois de assinada.
	const timestamp = String(Math.floor(Date.now() / 1000));
	const raw = new Uint8Array(body).buffer;
	const signature = await signInboundV2(SECRET, raw, "x@fora.test", "a@cartorio-a.test", "{}", timestamp);
	const signed = (h) => { h.set("x-mailflare-timestamp", timestamp); h.set("x-mailflare-signature", signature); };
	assert.equal((await post(signed)).status, 401);
	assert.equal((await post((h) => { signed(h); h.delete("x-mailflare-trace"); })).status, 200);
});
