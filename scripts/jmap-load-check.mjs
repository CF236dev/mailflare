// Carga local do JMAP com N Cartórios simulados, sem rede e sem dado real.
// Uso: npm run db:bundle && node scripts/jmap-load-check.mjs [cartorios=50] [leituras=20] [envios=5]
// O servidor roda dentro do processo, com SQLite em arquivo temporário e o Resend trocado por um dublê.
// Confere o isolamento (cada Cartório só vê o que é seu, cada envio sai com a chave do próprio Cartório)
// e os dois limites de taxa com os valores padrão do modo Node. Sai com código 1 se alguma conferência falhar.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [cartorios = 50, leituras = 20, envios = 5] = process.argv.slice(2).map(Number);
const outDir = mkdtempSync(join(root, "tests", ".tmp-jmap-carga-"));
const dbDir = mkdtempSync(join(tmpdir(), "jmap-carga-"));
process.on("exit", () => {
	rmSync(outDir, { recursive: true, force: true });
	rmSync(dbDir, { recursive: true, force: true });
});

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
const { jmapRateLimiters } = await load("misc");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");

// Padrões do modo Node (server/runtime/misc.ts).
const PER_CLIENT = 6000;
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];
const failures = [];
const check = (ok, text) => { if (!ok) failures.push(text); };
const sent = [];
globalThis.fetch = async (url, init = {}) => {
	let from = null;
	try { from = JSON.parse(init.body).from ?? null; } catch {}
	sent.push({ url: String(url), authorization: new Headers(init.headers ?? {}).get("authorization"), from });
	return new Response(JSON.stringify({ id: `dublê-${sent.length}` }), { status: 200, headers: { "content-type": "application/json" } });
};
// O servidor avisa pedido lento e limitador no console. Aqui só interessa o resumo.
const print = (text) => process.stdout.write(`${text}\n`);
console.warn = console.log = console.info = () => {};

async function install(limiters) {
	const database = new SqliteDatabase(join(dbDir, `${crypto.randomUUID()}.sqlite`));
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const sql = database.db;
	const tenants = [];
	for (let i = 1; i <= cartorios; i++) {
		const n = String(i).padStart(3, "0");
		const tenant = { n, user: `user-${n}`, mailbox: `mb-${n}`, address: `caixa@cartorio-${n}.test`, secret: `Segredo-${n}-${crypto.randomUUID()}`, resendKey: `re_dublê_${n}` };
		sql.prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES (?, ?, ?, 'x', 'user', 1)").run(tenant.user, tenant.address, `Cartório ${n}`);
		sql.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, created_at) VALUES (?, ?, ?, ?, 'resend', 1)").run(`dom-${n}`, tenant.user, `cartorio-${n}.test`, `zone-${n}`);
		sql.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES (?, ?, ?, 'caixa', 1)").run(tenant.mailbox, tenant.user, `dom-${n}`);
		const message = sql.prepare("INSERT INTO messages (id, mailbox_id, user_id, direction, from_addr, to_addr, subject, text_body, status, created_at) VALUES (?, ?, ?, 'inbound', 'fora@fora.test', ?, ?, 'corpo', 'received', ?)");
		for (let m = 0; m < 30; m++) message.run(`msg-${n}-${m}`, tenant.mailbox, tenant.user, tenant.address, `${tenant.secret} ${m}`, m + 1);
		const issued = await generateApiKey();
		sql.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES (?, ?, 'carga', ?, ?, ?, ?, 1)").run(`key-${n}`, tenant.user, issued.prefix, issued.hash, issued.sha256, JSON.stringify(["jmap"]));
		tenant.key = issued.fullKey;
		tenants.push(tenant);
	}
	const env = { DB: database, BUCKET: { put: async () => {}, get: async () => null, head: async () => null, delete: async () => {} }, ...limiters };
	const call = async (tenant, methodCalls, ip, headers = {}) => {
		const started = performance.now();
		const response = await handleJmapRequest(new Request("https://mail.test/jmap/api", {
			method: "POST",
			headers: { Authorization: `Bearer ${tenant.key}`, "Content-Type": "application/json", "x-mailflare-client-ip": ip, ...headers },
			body: JSON.stringify({ using: USING, methodCalls }),
		}), env);
		const text = await response.text();
		return { status: response.status, text, ms: performance.now() - started };
	};
	return { tenants, call, close: () => database.db.close() };
}

const read = (f, t, ip) => f.call(t, [
	["Email/query", { accountId: t.user, filter: { inMailbox: `${t.mailbox}~inbox` }, sort: [{ property: "receivedAt", isAscending: true }], limit: 50 }, "q"],
	["Email/get", { accountId: t.user, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["subject", "from", "to", "receivedAt"] }, "g"],
], ip);
const send = (f, t, ip, i) => f.call(t, [
	["Email/set", { accountId: t.user, create: { d: { mailboxIds: { [`${t.mailbox}~drafts`]: true }, from: [{ email: t.address }], to: [{ email: "destino@fora.test" }], subject: `Envio ${t.n}-${i}`, bodyValues: { b: { value: "Corpo" } }, textBody: [{ partId: "b", type: "text/plain" }] } } }, "a"],
	["EmailSubmission/set", { accountId: t.user, create: { s: { emailId: "#d", identityId: `${t.mailbox}~${t.address}` } } }, "b"],
], ip, { "X-Mailflare-Resend-Key": t.resendKey });
const percentile = (values, p) => values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];
const count = (results, status) => results.filter((r) => r.status === status).length;

// 1. Carga normal: cada Cartório chega de um endereço próprio, tudo ao mesmo tempo.
{
	const f = await install(jmapRateLimiters({}));
	sent.length = 0;
	const started = performance.now();
	const results = await Promise.all(f.tenants.flatMap((t) => [
		...Array.from({ length: leituras }, async () => ({ t, kind: "leitura", ...(await read(f, t, `10.0.0.${Number(t.n)}`)) })),
		...Array.from({ length: envios }, async (_, i) => ({ t, kind: "envio", ...(await send(f, t, `10.0.0.${Number(t.n)}`, i)) })),
	]));
	const seconds = (performance.now() - started) / 1000;
	const secretOf = new Map(f.tenants.map((t) => [t.secret, t.n]));
	for (const r of results) {
		check(r.status === 200, `1: ${r.kind} do Cartório ${r.t.n} respondeu ${r.status}`);
		if (r.kind === "leitura") {
			check(r.text.includes(r.t.secret), `1: leitura do Cartório ${r.t.n} não trouxe a própria mensagem`);
			for (const found of r.text.match(/Segredo-\d{3}-[0-9a-f-]{36}/g) ?? []) check(secretOf.get(found) === r.t.n, `1: leitura do Cartório ${r.t.n} trouxe mensagem do Cartório ${secretOf.get(found)}`);
		} else check(/"created":\{"s"/.test(r.text), `1: envio do Cartório ${r.t.n} não foi criado`);
	}
	const sends = sent.filter((s) => /\/emails(\?|$)/.test(s.url));
	check(sends.length === cartorios * envios, `1: o provedor recebeu ${sends.length} envios, esperava ${cartorios * envios}`);
	const keyOf = new Map(f.tenants.map((t) => [`Bearer ${t.resendKey}`, t]));
	for (const s of sends) {
		const owner = keyOf.get(s.authorization);
		check(owner && String(s.from).includes(owner.address), `1: envio de ${s.from} saiu com a chave de ${owner?.address ?? "ninguém"}`);
	}
	const ms = results.map((r) => r.ms);
	print(`1. Carga normal: ${cartorios} Cartórios, ${results.length} pedidos em ${seconds.toFixed(1)} s (${Math.round(results.length / seconds)} por segundo). Latência p50 ${Math.round(percentile(ms, 0.5))} ms, p95 ${Math.round(percentile(ms, 0.95))} ms, máxima ${Math.round(Math.max(...ms))} ms. 200: ${count(results, 200)}, 429: ${count(results, 429)}. Envios no provedor: ${sends.length}.`);
	f.close();
}

// 2. Um Cartório barulhento estoura o orçamento da própria chave. Os outros seguem atendidos.
{
	const f = await install(jmapRateLimiters({}));
	const [noisy, ...others] = f.tenants;
	const burst = await Promise.all(Array.from({ length: 400 }, () => read(f, noisy, "10.0.1.1")));
	const quiet = await Promise.all(others.map((t) => read(f, t, `10.0.2.${Number(t.n)}`)));
	check(count(burst, 200) === 300 && count(burst, 429) === 100, `2: o barulhento teve ${count(burst, 200)} aceitos e ${count(burst, 429)} recusados, esperava 300 e 100`);
	check(count(quiet, 200) === others.length, `2: só ${count(quiet, 200)} de ${others.length} Cartórios quietos foram atendidos`);
	print(`2. Um Cartório com 400 pedidos em um minuto: ${count(burst, 200)} aceitos, ${count(burst, 429)} recusados com 429. Os outros ${others.length}: ${count(quiet, 200)} atendidos.`);
	f.close();
}

// 3. Todos os Cartórios atrás de um endereço só, como o MailCart chega: o orçamento por endereço é somado.
{
	const f = await install(jmapRateLimiters({}));
	const perTenant = Math.ceil((PER_CLIENT * 1.25) / cartorios);
	const results = await Promise.all(f.tenants.flatMap((t) => Array.from({ length: perTenant }, async () => ({ t, ...(await read(f, t, "10.0.3.1")) }))));
	const starved = f.tenants.filter((t) => !results.some((r) => r.t === t && r.status === 200)).length;
	check(count(results, 200) === Math.min(PER_CLIENT, results.length), `3: ${count(results, 200)} aceitos de um endereço só, esperava ${PER_CLIENT}`);
	print(`3. ${cartorios} Cartórios atrás de um endereço só, ${perTenant} pedidos cada (${results.length} no minuto): ${count(results, 200)} aceitos, ${count(results, 429)} recusados. Cartórios sem nenhum pedido aceito: ${starved}.`);
	f.close();
}

// 4. Adivinhação de chave: recusada pelo orçamento do endereço, sem gastar o de nenhuma chave.
{
	const f = await install(jmapRateLimiters({}));
	const guesses = await Promise.all(Array.from({ length: PER_CLIENT * 1.25 }, (_, i) => f.call({ key: `mf_chave_falsa_${i}` }, [], "10.0.4.1")));
	const real = await read(f, f.tenants[0], "10.0.4.2");
	check(count(guesses, 401) === PER_CLIENT && count(guesses, 429) === PER_CLIENT / 4, `4: ${count(guesses, 401)} respostas 401 e ${count(guesses, 429)} respostas 429, esperava ${PER_CLIENT} e ${PER_CLIENT / 4}`);
	check(real.status === 200, `4: a chave certa de outro endereço respondeu ${real.status}`);
	print(`4. ${guesses.length} chaves falsas de um endereço: ${count(guesses, 401)} respostas 401, ${count(guesses, 429)} respostas 429. Chave certa de outro endereço: ${real.status}.`);
	f.close();
}

if (failures.length) {
	console.error(`\n${failures.length} conferência(s) falharam:`);
	for (const text of failures.slice(0, 20)) console.error(`- ${text}`);
	process.exit(1);
}
print("\nTodas as conferências passaram.");
