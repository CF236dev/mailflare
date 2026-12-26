import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { format } from "node:util";
import { build } from "esbuild";

// A fila do modo Node não pode escrever no log o conteúdo do item: ele leva endereços,
// e o item de importação leva a senha do IMAP.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-queue-log-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({ entryPoints: { queue: join(root, "server/runtime/queue.ts") }, outdir: outDir, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", target: "node22", tsconfig: join(root, "tsconfig.json"), logLevel: "silent" });
const { InProcessQueue, describeJob } = await import(pathToFileURL(join(outDir, "queue.mjs")).href);

test("item que falha até a fila desistir não deixa senha, endereço nem corpo no log", async (t) => {
	const lines = [];
	const real = console.error;
	console.error = (...args) => void lines.push(format(...args));
	t.after(() => { console.error = real; });
	const queue = new InProcessQueue("teste", { maxRetries: 0 });
	t.after(() => queue.stop());
	let ran = 0;
	queue.setConsumer(async (body) => { ran++; throw new Error(`Failed query: insert into x params: ${JSON.stringify(body)}`, { cause: new Error("banco fora") }); });
	await queue.send({ kind: "import.run", jobId: "job-123", password: "Senha-IMAP-Sigilosa-77", from: "pessoa@fora-sigilo.test", to: "caixa@cartorio-a.test", subject: "Assunto-Sigiloso-5521" });
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(ran, 1, "o consumidor rodou");
	const log = lines.join("\n");
	assert.match(log, /giving up after 0 retries/, "a desistência foi registrada");
	assert.match(log, /kind=import\.run jobId=job-123/, "o log diz qual item foi");
	assert.match(log, /banco fora/, "o log traz a causa");
	for (const secret of ["Senha-IMAP-Sigilosa-77", "pessoa@fora-sigilo.test", "caixa@cartorio-a.test", "Assunto-Sigiloso-5521", "params:"]) assert.ok(!log.includes(secret), `log traz ${secret}`);
});

test("describeJob só devolve os campos que localizam o item", () => {
	assert.equal(describeJob({ rawR2Key: "inbound/abc.eml", from: "a@b.test", to: "c@d.test" }), "rawR2Key=inbound/abc.eml");
	assert.equal(describeJob({ from: "a@b.test" }), "job");
	assert.equal(describeJob(null), "job");
});
