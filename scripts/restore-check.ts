/**
 * Checks a restored database against the numbers taken from the original. Reads only, and prints
 * counts and message ids, never content.
 *
 *   npm run restore:check -- snapshot <DATABASE_URL> > before.json      at backup time, on the original
 *   npm run restore:check -- compare <RESTORED_URL> before.json         on the temporary instance
 *
 * Blobs are read with the same S3_* or B2_* variables as the server; without them only the database is checked.
 * Set MAILFLARE_DB_DIALECT to match the URL. Exit code 1 means something does not match.
 */
import { readFileSync } from "node:fs";
import { eq, inArray, sql } from "drizzle-orm";
import { createDb } from "@/db";
import { messageAttachments, messages } from "@/db/schema";
import { getDatabaseConfig } from "@/db/with-database";
import { openExternalDatabase } from "@/db/external";
import { listTableNames, quoteIdentifier } from "@/db/introspect";
import { withStorage } from "@/lib/storage";

const SAMPLE = 10;
type Snapshot = { takenAt: string; counts: Record<string, number>; sample: Array<{ id: string; bodyLength: number; attachments: number }> };

const [mode, url, file] = process.argv.slice(2);
if (!url || !(mode === "snapshot" || (mode === "compare" && file))) throw new Error("usage: restore-check snapshot <DATABASE_URL> | compare <DATABASE_URL> <snapshot.json>");
const config = getDatabaseConfig({ DATABASE_URL: url } as never);
const external = openExternalDatabase(config, true);
const d1 = external as unknown as D1Database;
const db = createDb(d1);

async function countTables(): Promise<Record<string, number>> {
	const counts: Record<string, number> = {};
	for (const table of [...(await listTableNames(d1))].sort()) {
		const row = await d1.prepare(`SELECT count(*) AS n FROM ${quoteIdentifier(config.dialect, table)}`).first<{ n: number }>();
		counts[table] = Number(row?.n ?? 0);
	}
	return counts;
}

const bodyLength = (row: { textBody: string | null; htmlBody: string | null }) => (row.textBody?.length ?? 0) + (row.htmlBody?.length ?? 0);

async function describeMessages(ids: string[]) {
	if (!ids.length) return [];
	const rows = await db.select({ id: messages.id, textBody: messages.textBody, htmlBody: messages.htmlBody, rawR2Key: messages.rawR2Key }).from(messages).where(inArray(messages.id, ids));
	return Promise.all(rows.map(async (row) => {
		const files = await db.select({ r2Key: messageAttachments.r2Key }).from(messageAttachments).where(eq(messageAttachments.messageId, row.id));
		return { id: row.id, bodyLength: bodyLength(row), attachments: files.length, keys: [row.rawR2Key, ...files.map((item) => item.r2Key)].filter((key): key is string => !!key) };
	}));
}

async function takeSnapshot(): Promise<Snapshot> {
	const counts = await countTables();
	const random = config.dialect === "mysql" ? sql`rand()` : sql`random()`;
	const picked = await db.select({ id: messages.id }).from(messages).orderBy(random).limit(SAMPLE);
	const sample = (await describeMessages(picked.map((row) => row.id))).map(({ id, bodyLength: length, attachments }) => ({ id, bodyLength: length, attachments }));
	return { takenAt: new Date().toISOString(), counts, sample };
}

async function compare(before: Snapshot): Promise<number> {
	let failed = 0;
	const report = (ok: boolean, text: string) => {
		if (!ok) failed += 1;
		console.log(`${ok ? "ok  " : "FAIL"} ${text}`);
	};
	const counts = await countTables();
	const names = [...new Set([...Object.keys(before.counts), ...Object.keys(counts)])].sort();
	const different = names.filter((name) => before.counts[name] !== counts[name]);
	for (const name of different) report(false, `${name}: ${before.counts[name] ?? "absent"} before, ${counts[name] ?? "absent"} restored`);
	report(names.length > 0 && different.length === 0, `${names.length - different.length} of ${names.length} tables have the same number of rows`);

	const bucket = withStorage({ ...process.env } as never).BUCKET as R2Bucket | undefined;
	if (!bucket) console.log("skip attachments and raw mail: no storage variables");
	const restored = new Map((await describeMessages(before.sample.map((item) => item.id))).map((item) => [item.id, item]));
	for (const item of before.sample) {
		const found = restored.get(item.id);
		if (!found) {
			report(false, `message ${item.id} is missing`);
			continue;
		}
		const missing = bucket ? (await Promise.all(found.keys.map(async (key) => !(await bucket.head(key))))).filter(Boolean).length : 0;
		report(found.bodyLength === item.bodyLength && found.attachments === item.attachments && missing === 0, `message ${item.id}: body ${found.bodyLength}/${item.bodyLength}, attachments ${found.attachments}/${item.attachments}, objects missing ${missing}`);
	}
	if (!before.sample.length) console.log("skip messages: the snapshot had none");
	return failed;
}

let code = 0;
try {
	if (mode === "snapshot") console.log(JSON.stringify(await takeSnapshot(), null, 2));
	else {
		const failed = await compare(JSON.parse(readFileSync(file, "utf8")) as Snapshot);
		console.log(failed ? `\n${failed} FAILED` : "\nthe restore matches the snapshot");
		code = failed ? 1 : 0;
	}
} finally {
	await external.sqlExecutor.close?.();
}
process.exit(code);
