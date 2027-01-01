const SERVED = new Set([
	"/api/health",
	"/.well-known/jmap",
	// Provider deliveries: each one verifies its own signature or secret.
	"/api/inbound",
	"/api/inbound/resend",
	"/api/inbound/ses",
]);

/**
 * What mailflare answers, on Node and on Workers, in every mode. It is the
 * layer under MailCart: people sign in there, through the IdP. The screens and
 * the routes behind them are left out, because their login does not go through
 * the IdP and the first visitor to /setup would become the administrator. It is
 * an allowlist with no switch: opening anything else is a code change.
 */
export function isServedPath(rawUrl: string): boolean {
	const path = rawUrl.split(/[?#]/, 1)[0]!;
	if (SERVED.has(path)) return true;
	if (!path.startsWith("/jmap/") || path.includes("\\")) return false;
	// Next resolves dot segments and decodes the path, so /jmap/../inbox must not pass as JMAP.
	return path.slice(1).split("/").every((segment) => {
		try {
			const decoded = decodeURIComponent(segment);
			return decoded !== "" && decoded !== "." && decoded !== ".." && !/[/\\]\.{1,2}([/\\]|$)|^\.{1,2}[/\\]/.test(decoded);
		} catch {
			return false;
		}
	});
}
