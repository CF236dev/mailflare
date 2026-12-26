import { getClientIp } from "@/lib/auth/client-ip";

/** Seconds a refused client is told to wait; the limiters count per minute. */
export const JMAP_RETRY_AFTER_SECONDS = 60;

/**
 * Budget of one API key across `/jmap/*`. No limiter configured means no
 * limit. A limiter that is configured but fails refuses the request: the
 * budget protects the mailbox data behind the key, so it does not open on error.
 */
export async function allowJmapRequest(env: CloudflareEnv, keyId: string): Promise<boolean> {
	return allow(env.JMAP_RATE_LIMIT, `jmap:${keyId}`);
}

/**
 * Budget of one client address across `/jmap/*`, spent before the key is
 * looked up. It bounds how fast keys can be guessed and how much an
 * unauthenticated caller can make the database work. Several mailboxes
 * synced from one server share it, so it is the wider of the two budgets.
 */
export async function allowJmapClient(env: CloudflareEnv, request: Request): Promise<boolean> {
	return allow(env.JMAP_CLIENT_RATE_LIMIT, `jmap-client:${getClientIp(request) ?? "unknown"}`);
}

async function allow(limiter: RateLimit | undefined, key: string): Promise<boolean> {
	if (!limiter) return true;
	try {
		return (await limiter.limit({ key })).success;
	} catch (error) {
		console.warn("JMAP rate limiter unavailable, refusing the request", error);
		return false;
	}
}
