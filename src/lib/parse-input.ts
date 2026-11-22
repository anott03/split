import { Schema, SchemaIssue } from "effect";

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

export function firstIssueMessage(error: Schema.SchemaError): string {
	const [issue] = formatIssues(error.issue).issues;
	return issue?.message ?? "Invalid input";
}
