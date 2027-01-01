import { isValidHostname } from "@/lib/domains/utils";

type CartorioEnv = Partial<Pick<CloudflareEnv, "S3_CARTORIO_BUCKETS">>;

const BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
/** The bucket of a Cartório is shared with the other nTask modules, and mailflare's service account reaches only this prefix. */
const ROOT = "mailflare/d/";
const MAIL_KEY = /^mailflare\/d\/([^/]+)\/./;

/** True when mail is kept in one bucket per Cartório (S3_CARTORIO_BUCKETS). */
export function hasCartorioBuckets(env: CartorioEnv): boolean {
	return Boolean(env.S3_CARTORIO_BUCKETS?.trim());
}

/**
 * Domain to bucket, read from S3_CARTORIO_BUCKETS: a JSON object with one entry per Cartório,
 * `{"bucket-of-a":["a.example","mail.a.example"],"bucket-of-b":["b.example"]}`. Any mistake
 * throws, so a wrong map stops the server instead of sending mail to the wrong bucket.
 */
export function parseCartorioBuckets(env: CartorioEnv): Map<string, string> {
	const fail = (reason: string): never => { throw new Error(`S3_CARTORIO_BUCKETS ${reason}.`); };
	let parsed: unknown;
	try {
		parsed = JSON.parse(env.S3_CARTORIO_BUCKETS ?? "");
	} catch {
		return fail("is not valid JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fail("must be an object of bucket to list of domains");
	const byDomain = new Map<string, string>();
	for (const [bucket, domains] of Object.entries(parsed)) {
		if (!BUCKET_PATTERN.test(bucket)) fail("has an invalid bucket name");
		if (!Array.isArray(domains) || !domains.length) fail("has a bucket without domains");
		for (const domain of domains as unknown[]) {
			if (typeof domain !== "string" || domain !== domain.toLowerCase() || !isValidHostname(domain)) fail("has an invalid domain");
			if (byDomain.has(domain as string)) fail("names the same domain twice");
			byDomain.set(domain as string, bucket);
		}
	}
	if (!byDomain.size) fail("names no bucket");
	return byDomain;
}

export function isDenied(error: unknown): boolean {
	return (error as { status?: unknown } | null)?.status === 403;
}

/**
 * Stores raw mail under a key made from its content. A sender that retries sends the same
 * bytes to the same key, and a service account that may create but not replace objects gets a
 * 403 for it. The mail is already safe then, so the delivery goes on instead of bouncing.
 */
export async function putOnce(bucket: R2Bucket, key: string, value: ArrayBuffer, options: R2PutOptions): Promise<void> {
	try {
		await bucket.put(key, value, options);
	} catch (error) {
		if (!isDenied(error)) throw error;
		const existing = await bucket.head(key).catch(() => null);
		if (existing?.size !== value.byteLength) throw error;
	}
}

/** Throws unless the domain has a bucket. Without the map there is nothing to check. */
export function assertDomainHasBucket(env: CartorioEnv, hostname: string): void {
	if (hasCartorioBuckets(env) && !parseCartorioBuckets(env).has(hostname.toLowerCase())) throw new Error("This domain has no bucket in S3_CARTORIO_BUCKETS.");
}

/**
 * The key a piece of mail is stored under. With one bucket per Cartório it carries the
 * domain, which is what picks the bucket; a domain without a bucket is refused.
 */
export function mailObjectKey(env: CartorioEnv, hostname: string | null | undefined, key: string): string {
	if (!hasCartorioBuckets(env)) return key;
	const domain = hostname?.toLowerCase() ?? "";
	assertDomainHasBucket(env, domain);
	return `${ROOT}${domain}/${key}`;
}

/** Every place where keys starting with `prefix` can be: one per domain, or just `prefix` with a single bucket. */
export function mailObjectPrefixes(env: CartorioEnv, prefix: string): string[] {
	if (!hasCartorioBuckets(env)) return [prefix];
	return [...parseCartorioBuckets(env).keys()].map((domain) => `${ROOT}${domain}/${prefix}`);
}

export function domainOfMailKey(key: string): string | null {
	return MAIL_KEY.exec(key)?.[1] ?? null;
}
