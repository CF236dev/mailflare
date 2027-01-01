import { and, eq, ne } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { apiKeys, domains, mailboxAliases, mailboxes, users } from "@/db/schema";
import { apiKeyLookupPrefix, hashApiKey, scopesToJson } from "@/lib/api-keys";
import { PASSWORDLESS_PASSWORD_HASH } from "@/lib/auth/password";
import { normalizeHostname, isValidHostname } from "@/lib/domains/utils";
import { MANUAL_ZONE_ID } from "@/lib/domains/provision";
import { newId } from "@/lib/ids";

export type ProvisionJmapInput = {
	address: string;
	displayName?: string;
	/** Chosen by the operator, who keeps it. Only its hash is stored. */
	key: string;
	sendingProvider: "none" | "resend";
	receivingProvider: "none" | "resend";
	/** Stop every other key of this mailbox: the way to replace a lost or leaked one. */
	revokeOthers?: boolean;
};

const KEY_PATTERN = /^ep_[A-Za-z0-9_-]{32,}$/;
/** Neither a SHA-256 nor a bcrypt hash, so no secret matches it. */
const REVOKED_KEY_HASH = "!revoked";
const LOCAL_PART_PATTERN = /^[a-z0-9._%+-]{1,64}$/;

/**
 * Create a mailbox and a JMAP key for it without a screen. Each mailbox gets an
 * account of its own, so its key reads that mailbox only, and the domain belongs
 * to a separate account. None of them has a password. Running it again with the
 * same values changes nothing; a new key is added next to the old one.
 */
export async function provisionJmapMailbox(db: AppDatabase, input: ProvisionJmapInput) {
	if (!KEY_PATTERN.test(input.key)) throw new Error("The key must start with ep_ and carry at least 32 more letters, digits, - or _.");
	const at = input.address.lastIndexOf("@");
	const localPart = input.address.slice(0, Math.max(at, 0)).trim().toLowerCase();
	const hostname = normalizeHostname(input.address.slice(at + 1));
	if (!LOCAL_PART_PATTERN.test(localPart) || !isValidHostname(hostname)) throw new Error("The mailbox address is not valid.");
	const address = `${localPart}@${hostname}`;
	const ownerEmail = `owner@${hostname}.invalid`;
	const keySha256 = await hashApiKey(input.key);

	const [domain] = await db.select().from(domains).where(eq(domains.hostname, hostname)).limit(1);
	const [mailbox] = domain
		? await db.select().from(mailboxes).where(and(eq(mailboxes.domainId, domain.id), eq(mailboxes.localPart, localPart))).limit(1)
		: [];
	const [account] = await db.select().from(users).where(eq(users.email, address)).limit(1);
	const [knownKey] = await db.select({ userId: apiKeys.userId }).from(apiKeys).where(eq(apiKeys.keySha256, keySha256)).limit(1);

	// Every refusal comes before the first write.
	if (domain) {
		const [owner] = await db.select({ email: users.email }).from(users).where(eq(users.id, domain.userId)).limit(1);
		if (owner?.email !== ownerEmail) throw new Error("This domain belongs to an account created another way.");
		if (domain.sendingProvider !== input.sendingProvider || domain.receivingProvider !== input.receivingProvider) throw new Error("This domain already uses other providers.");
		const [alias] = await db.select({ id: mailboxAliases.id }).from(mailboxAliases).where(and(eq(mailboxAliases.domainId, domain.id), eq(mailboxAliases.localPart, localPart))).limit(1);
		if (alias) throw new Error("An alias already uses this address.");
	}
	if (mailbox && mailbox.userId !== account?.id) throw new Error("This mailbox belongs to another account.");
	if (account && (account.role !== "user" || account.passwordHash !== PASSWORDLESS_PASSWORD_HASH)) throw new Error("This address belongs to an account created another way.");
	if (knownKey && knownKey.userId !== account?.id) throw new Error("This key already belongs to another mailbox.");

	let domainId = domain?.id;
	if (!domainId) {
		const [existingOwner] = await db.select({ id: users.id }).from(users).where(eq(users.email, ownerEmail)).limit(1);
		const ownerId = existingOwner?.id ?? newId("usr");
		if (!existingOwner) await db.insert(users).values({ id: ownerId, email: ownerEmail, name: hostname, passwordHash: PASSWORDLESS_PASSWORD_HASH, remoteContentMode: "ask" });
		domainId = newId("dom");
		await db.insert(domains).values({
			id: domainId, userId: ownerId, hostname, zoneId: MANUAL_ZONE_ID, status: "active", routingStatus: "manual",
			sendingProvider: input.sendingProvider, receivingProvider: input.receivingProvider,
			sendingRequested: input.sendingProvider !== "none",
		});
	}
	const userId = account?.id ?? newId("usr");
	const displayName = input.displayName?.trim() || localPart;
	if (!account) await db.insert(users).values({ id: userId, email: address, name: displayName, passwordHash: PASSWORDLESS_PASSWORD_HASH, remoteContentMode: "ask" });
	const mailboxId = mailbox?.id ?? newId("mbx");
	if (!mailbox) await db.insert(mailboxes).values({ id: mailboxId, userId, domainId, localPart, displayName, useAllDomains: false });
	if (!knownKey) {
		await db.insert(apiKeys).values({ id: newId("key"), userId, name: "MailCart", prefix: apiKeyLookupPrefix(input.key), keyHash: keySha256, keySha256, scopes: scopesToJson(["jmap"]) });
	}
	// An update, because the application role has no DELETE.
	const revoked = input.revokeOthers
		? await db.update(apiKeys).set({ keySha256: null, keyHash: REVOKED_KEY_HASH })
			.where(and(eq(apiKeys.userId, userId), ne(apiKeys.keyHash, keySha256), ne(apiKeys.keyHash, REVOKED_KEY_HASH))).returning({ id: apiKeys.id })
		: [];
	return { mailboxId, address, revokedKeys: revoked.length, createdDomain: !domain, createdMailbox: !mailbox, createdKey: !knownKey };
}
