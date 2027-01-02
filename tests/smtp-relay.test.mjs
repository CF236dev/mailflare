import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import dns from "node:dns";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import nodemailer from "nodemailer";

// A entrada SMTP que roda fora do Cloud Run: recebe na porta 25 e entrega em /api/inbound, assinado.
// O servidor de destino aqui é fictício e confere a assinatura com a função de verdade.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-relay-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		relay: join(root, "server/runtime/smtp-relay.ts"),
		signature: join(root, "src/lib/email/intake-signature.ts"),
		authentication: join(root, "src/lib/spam/analyzers/authentication.ts"),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
});
const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const { startSmtpRelay, relayHeaderMap } = await load("relay");
const { verifyInboundSignatureV2 } = await load("signature");
const { analyzeAuthentication } = await load("authentication");

const SECRET = "segredo-ficticio";
const pair = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const RECORDS = {
	"fora.test": "v=spf1 ip4:127.0.0.1 -all",
	"s1._domainkey.fora.test": `v=DKIM1; k=rsa; p=${pair.publicKey.toString("base64")}`,
	"_dmarc.fora.test": "v=DMARC1; p=reject",
};
const DKIM = { domainName: "fora.test", keySelector: "s1", privateKey: pair.privateKey };

async function fixture(t, answer = () => [200, { action: "store", forwardTo: null }]) {
	t.mock.method(dns.promises, "resolve", async (name, type) => {
		if (type === "TXT" && RECORDS[name]) return [[RECORDS[name]]];
		throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
	});
	for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
	const received = [];
	const web = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const raw = Buffer.concat(chunks);
		const h = request.headers;
		const entry = { path: request.url, from: h["x-mailflare-from"], to: h["x-mailflare-to"], headers: JSON.parse(h["x-mailflare-headers"]), raw: raw.toString() };
		entry.signed = await verifyInboundSignatureV2(SECRET, h["x-mailflare-signature"], new Uint8Array(raw).buffer, entry.from, entry.to, h["x-mailflare-headers"], h["x-mailflare-timestamp"]);
		received.push(entry);
		const [status, body] = answer(entry);
		response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
	}).listen(0, "127.0.0.1");
	await once(web, "listening");
	t.after(() => { web.closeAllConnections(); return new Promise((done) => web.close(done)); });
	const relay = startSmtpRelay({ url: `http://127.0.0.1:${web.address().port}`, secret: SECRET, domains: ["Teste-A.test", " teste-b.test "], port: 0, host: "127.0.0.1", hostname: "mx.teste-a.test", tls: null, maxSize: 20_000 });
	await once(relay.server, "listening");
	t.after(() => new Promise((done) => relay.close(done)));
	const send = (message, dkim) => nodemailer.createTransport({ host: "127.0.0.1", port: relay.server.address().port, secure: false, ignoreTLS: true, name: "fora.test", ...(dkim ? { dkim } : {}) })
		.sendMail({ from: "x@fora.test", to: "a@teste-a.test", subject: "Certidão pronta", text: "corpo", ...message });
	return { received, send };
}

test("entrega assinada em /api/inbound, com SPF, DKIM e DMARC conferidos", async (t) => {
	const f = await fixture(t);
	await f.send({ headers: { "Authentication-Results": "mx.cloudflare.net; dmarc=fail" } }, DKIM);
	assert.equal(f.received.length, 1);
	const [entry] = f.received;
	assert.deepEqual([entry.path, entry.from, entry.to, entry.signed], ["/api/inbound", "x@fora.test", "a@teste-a.test", true]);
	assert.match(entry.raw, /corpo/);
	assert.deepEqual(analyzeAuthentication(entry.headers).map((signal) => signal.id).sort(), ["dkim_passed", "dmarc_passed", "spf_passed"]);
});

test("remetente falso chega marcado como reprovado, mesmo se ele escrever que passou", async (t) => {
	const f = await fixture(t);
	RECORDS["fora.test"] = "v=spf1 -all";
	t.after(() => { RECORDS["fora.test"] = "v=spf1 ip4:127.0.0.1 -all"; });
	await f.send({ headers: { "Authentication-Results": "mx.cloudflare.net; spf=pass dkim=pass dmarc=pass" } });
	const ids = analyzeAuthentication(f.received[0].headers).map((signal) => signal.id);
	assert.ok(ids.includes("dmarc_failed") && ids.includes("spf_failed"), ids.join());
	assert.ok(!ids.some((id) => id.endsWith("_passed")), ids.join());
});

test("aviso de devolução, que vem sem remetente, também é entregue", async (t) => {
	const f = await fixture(t);
	await f.send({ envelope: { from: "", to: ["a@teste-a.test"] } });
	assert.deepEqual([f.received[0].from, f.received[0].signed], ["", true]);
});

test("um envio por destinatário, e domínio de fora é recusado antes da mensagem", async (t) => {
	const f = await fixture(t);
	await f.send({ to: "a@teste-a.test, b@teste-b.test" });
	assert.deepEqual(f.received.map((entry) => entry.to), ["a@teste-a.test", "b@teste-b.test"]);
	await assert.rejects(f.send({ to: "y@outro.test" }), (error) => error.responseCode === 550);
	assert.equal(f.received.length, 2);
});

test("falha do servidor pede nova tentativa, recusa e tamanho voltam ao remetente", async (t) => {
	let answer = [500, {}];
	const f = await fixture(t, () => answer);
	await assert.rejects(f.send({}), (error) => error.responseCode === 451);
	answer = [200, { action: "reject", reason: "Caixa inexistente" }];
	await assert.rejects(f.send({}), (error) => error.responseCode === 550 && /Caixa inexistente/.test(error.response));
	const before = f.received.length;
	await assert.rejects(f.send({ text: "x".repeat(40_000) }), (error) => error.responseCode === 552);
	assert.equal(f.received.length, before);
});

test("só parte com https, segredo e domínio, e o mapa de cabeçalhos cabe num cabeçalho HTTP", () => {
	const base = { url: "https://mailflare.test", secret: SECRET, domains: ["teste-a.test"], port: 0, tls: null };
	assert.throws(() => startSmtpRelay({ ...base, url: "http://mailflare.test" }), /https/);
	assert.throws(() => startSmtpRelay({ ...base, secret: "" }), /INBOUND_WEBHOOK_SECRET/);
	assert.throws(() => startSmtpRelay({ ...base, domains: [" "] }), /domain/);
	const map = relayHeaderMap({ subject: "é\r\nX-Falso: 1", from: "a".repeat(50_000), "x-outro": "fora" }, { spf: "PASS" });
	assert.ok(map.length < 8 * 1024);
	assert.match(map, /^[\x20-\x7e]*$/);
	assert.deepEqual(Object.keys(JSON.parse(map)).sort(), ["authentication-results", "from", "subject"]);
});
