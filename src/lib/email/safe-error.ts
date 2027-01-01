const MAX_PUBLIC_ERROR = 300;

/**
 * Text of a provider or network failure that is safe to return, store and log.
 * A provider may echo the request in its error, and a network error may quote
 * the headers: every value in `secrets` (the API key, the addresses, the subject
 * and the bodies of the message being sent) is cut out, and the text is bounded.
 */
export function redactedErrorText(text: string, secrets: Array<string | null | undefined>): string {
	let clean = text;
	// Longest first, so a value that contains another is removed whole.
	const values = [...new Set(secrets.filter((value): value is string => typeof value === "string" && value.trim().length >= 4))].sort((a, b) => b.length - a.length);
	for (const value of values) {
		clean = clean.split(value).join("[redacted]");
		// The same value as it appears inside a JSON string (escaped quotes and line breaks).
		const escaped = JSON.stringify(value).slice(1, -1);
		if (escaped !== value) clean = clean.split(escaped).join("[redacted]");
	}
	return clean.length > MAX_PUBLIC_ERROR ? `${clean.slice(0, MAX_PUBLIC_ERROR)}…` : clean;
}

/** A failed query carries the SQL text and its bound values (bodies, addresses) in the message. */
function isQueryError(error: Error): boolean {
	return error.message.startsWith("Failed query");
}

/** Message of a send failure for the caller, the job row and webhooks: never the SQL of a failed query. */
export function publicErrorMessage(error: unknown, fallback = "Send failed"): string {
	if (!(error instanceof Error)) return fallback;
	return isQueryError(error) ? "The request could not be recorded" : error.message;
}

/**
 * One line for the server log. A failed query is logged by the driver's own
 * message (the cause), without the SQL and its values; the frames say where.
 */
export function describeErrorForLog(error: unknown): string {
	if (!(error instanceof Error)) return "non-Error value thrown";
	const cause = error.cause instanceof Error ? error.cause.message : undefined;
	const message = isQueryError(error) ? `Failed query${cause ? ` (${cause.slice(0, MAX_PUBLIC_ERROR)})` : ""}` : error.message.slice(0, MAX_PUBLIC_ERROR);
	const frames = (error.stack ?? "").split("\n").filter((line) => line.trimStart().startsWith("at ")).slice(0, 4).map((line) => line.trim()).join(" < ");
	return `${error.name}: ${message}${frames ? ` | ${frames}` : ""}`;
}
