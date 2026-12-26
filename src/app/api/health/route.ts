import { getEnv } from "@/lib/cloudflare";
import { healthResponse } from "@/lib/health";

export const dynamic = "force-dynamic";

/** Uptime probe. Public on purpose: it answers ok or fail and opens nothing. */
export async function GET() {
	return healthResponse(getEnv());
}
