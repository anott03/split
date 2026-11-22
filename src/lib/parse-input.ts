import { ParseResult } from "effect";

export function firstIssueMessage(error: ParseResult.ParseError): string {
	const [issue] = ParseResult.ArrayFormatter.formatErrorSync(error);
	return issue?.message ?? "Invalid input";
}
