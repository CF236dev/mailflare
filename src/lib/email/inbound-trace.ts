import type { ProviderVerdicts } from "@/lib/spam/types";

/** What only the machine that took the SMTP connection knows. */
export type InboundTrace = { senderIp?: string; verdicts?: ProviderVerdicts };

/** The header map is JSON and has no raw line break, so the two parts cannot be confused. */
export function signedHeaders(headerMap: string, trace: string | null): string {
	return trace === null ? headerMap : `${headerMap}\n${trace}`;
}

/** Call only after the signature was verified. */
export function parseInboundTrace(trace: string): InboundTrace {
	try {
		const value = JSON.parse(trace) as InboundTrace;
		return { senderIp: value.senderIp, verdicts: value.verdicts };
	} catch {
		return {};
	}
}
