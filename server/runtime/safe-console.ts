import { describeErrorForLog } from "@/lib/email/safe-error";

const LEVELS = ["debug", "log", "info", "warn", "error"] as const;
const FAILED_QUERY = "Failed query";

function safeValue(value: unknown, depth = 0): unknown {
	if (value instanceof Error) return describeErrorForLog(value);
	// A framework may print the error as text; from here on it is SQL and bound values.
	if (typeof value === "string") {
		const start = value.indexOf(`${FAILED_QUERY}:`);
		return start < 0 ? value : `${value.slice(0, start)}${FAILED_QUERY} (details withheld)`;
	}
	if (depth < 2 && value && typeof value === "object") {
		if (Array.isArray(value)) return value.map((item) => safeValue(item, depth + 1));
		if (Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, safeValue(item, depth + 1)]));
	}
	return value;
}

/**
 * Keeps message bodies and addresses out of the server log. A failed database query carries
 * its SQL and bound values in the error, and any `console.error("...", error)`, ours or
 * Next's own for an unhandled route error, would print them whole. Every error goes out as
 * one line instead: name, short cause and where it happened.
 */
export function installSafeConsole(target: Console = console): void {
	for (const level of LEVELS) {
		const write = target[level].bind(target);
		target[level] = (...args: unknown[]) => write(...args.map((value) => safeValue(value)));
	}
}
