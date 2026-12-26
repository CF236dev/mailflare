import { describeErrorForLog } from "@/lib/email/safe-error";

/** How long one result is reused: the route has no login, so callers must not be able to drive the database. */
const CACHE_MS = 10_000;
const TIMEOUT_MS = 3_000;
/** Looked up, never written: a missing object is the healthy answer. */
const PROBE_KEY = "healthcheck/probe";

let cached: { env: CloudflareEnv["DB"]; at: number; result: Promise<boolean> } | null = null;

/** True when the database and the object storage both answer in time. The reason for a failure goes only to the log. */
export function isHealthy(env: CloudflareEnv, now = Date.now()): Promise<boolean> {
	if (cached && cached.env === env.DB && now - cached.at < CACHE_MS) return cached.result;
	const result = Promise.all([
		probe("database", () => env.DB.prepare("SELECT 1 AS ok").first()),
		probe("storage", () => env.BUCKET.head(PROBE_KEY)),
	]).then((checks) => checks.every(Boolean));
	cached = { env: env.DB, at: now, result };
	return result;
}

async function probe(name: string, run: () => Promise<unknown>): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			run(),
			new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${TIMEOUT_MS} ms`)), TIMEOUT_MS); }),
		]);
		return true;
	} catch (error) {
		console.error(`Health check failed: ${name}`, describeErrorForLog(error));
		return false;
	} finally {
		clearTimeout(timer);
	}
}

/** Body and status only: no version, name, count or reason, because anyone can call the route. */
export async function healthResponse(env: CloudflareEnv): Promise<Response> {
	const ok = await isHealthy(env);
	return new Response(JSON.stringify({ status: ok ? "ok" : "fail" }), {
		status: ok ? 200 : 503,
		headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
	});
}
