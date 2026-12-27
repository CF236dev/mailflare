/**
 * Create a mailbox and its JMAP key on the server, without opening a screen:
 *
 *   MAILBOX_JMAP_KEY=ep_... node dist/mailbox-create.mjs <address> [name] [--sending=resend|none] [--receiving=resend|none] [--revoke-others]
 *
 * With --revoke-others, every other key of the mailbox stops working: use it to replace a key.
 * Needs DATABASE_URL, and S3_CARTORIO_BUCKETS with the value the server has. The key comes in through the environment and is never
 * printed, so it does not end up in the job log.
 */
import { createDb } from "@/db";
import { openExternalDatabase } from "@/db/external";
import { getDatabaseConfig } from "@/db/with-database";
import { provisionJmapMailbox } from "@/lib/mailboxes/provision-jmap";
import { assertDomainHasBucket } from "@/lib/storage/cartorio-buckets";

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

const args = process.argv.slice(2);
const [address, displayName] = args.filter((arg) => !arg.startsWith("--"));
const unknown = args.find((arg) => arg.startsWith("--") && !/^--(revoke-others|(sending|receiving)=(resend|none))$/.test(arg));
if (!address || unknown) fail("Usage: MAILBOX_JMAP_KEY=ep_... mailbox-create <address> [name] [--sending=resend|none] [--receiving=resend|none] [--revoke-others]");
if (!process.env.DATABASE_URL?.trim()) fail("Set DATABASE_URL.");
const provider = (name: string, fallback: "resend" | "none") => (args.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1] ?? fallback) as "resend" | "none";

const external = openExternalDatabase(getDatabaseConfig(process.env as never), true);
try {
	// Before the first write: a mailbox without a bucket could not receive.
	assertDomainHasBucket(process.env as never, address!.slice(address!.lastIndexOf("@") + 1).trim());
	const result = await provisionJmapMailbox(createDb(external as unknown as D1Database), {
		address: address!,
		displayName,
		key: process.env.MAILBOX_JMAP_KEY?.trim() ?? "",
		sendingProvider: provider("sending", "resend"),
		receivingProvider: provider("receiving", "none"),
		revokeOthers: args.includes("--revoke-others"),
	});
	console.log(JSON.stringify({ event: "mailbox.create", mailboxId: result.mailboxId, createdDomain: result.createdDomain, createdMailbox: result.createdMailbox, createdKey: result.createdKey, revokedKeys: result.revokedKeys }));
} catch (error) {
	// A driver error quotes the statement and its values: only our own messages are shown.
	const own = error instanceof Error && !(error as { cause?: unknown }).cause && !(error as { code?: unknown }).code;
	console.error(own ? (error as Error).message : "The database refused the operation.");
	process.exitCode = 1;
} finally {
	await external.sqlExecutor.close?.();
}
