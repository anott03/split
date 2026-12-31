import { Data, Effect, Schema } from "effect";
import { revalidatePath } from "next/cache";
import { NotAuthenticated } from "@/lib/current-user";
import { isGroupMember } from "@/lib/groups";
import { firstIssueMessage } from "@/lib/parse-input";
import { runEffect } from "@/lib/telemetry";

export type ActionResult<T = undefined> =
	| { ok: true; data?: T }
	| { ok: false; error: string };

// `runAction()` on the client matches this string to trigger re-login.
const NOT_AUTHENTICATED = "Not authenticated";

/**
 * An expected, user-facing failure (validation, authorization, conflicts).
 * Returned to the client as `{ ok: false, error: reason }`; the action span
 * is not marked as an error.
 */
export class ActionRejected extends Data.TaggedError("ActionRejected")<{
	readonly reason: string;
}> {}

export const reject = (reason: string) => new ActionRejected({ reason });

/**
 * Decodes untrusted action input, rejecting with the first schema issue (or
 * `message`, when given).
 */
export const decodeInput = <S extends Schema.Constraint & { readonly DecodingServices: never }>(
	schema: S,
	input: unknown,
	message?: string,
) =>
	Schema.decodeUnknownEffect(schema)(input).pipe(
		Effect.mapError((error) =>
			reject(message ?? firstIssueMessage(error)),
		),
	);

export const requireGroupMember = (userId: string, groupId: string) =>
	isGroupMember(userId, groupId).pipe(
		Effect.flatMap((member) =>
			member
				? Effect.void
				: Effect.fail(reject("You are not a member of this group")),
		),
	);

export const revalidateHome = Effect.sync(() => revalidatePath("/"));

type ActionData<A> = [A] extends [void] ? undefined : A;

const isRejection = (error: unknown): error is ActionRejected | NotAuthenticated =>
	error instanceof ActionRejected || error instanceof NotAuthenticated;

/**
 * Runs a server action as a traced Effect.
 *
 * - The whole action is a `server` span named `action <name>`.
 * - `ActionRejected` / `NotAuthenticated` become `{ ok: false, error }`,
 *   recorded as `split.action.outcome = "rejected"` on the span.
 * - Any other failure is logged at error level, marks the span as failed, and
 *   is rethrown so the client's `runAction()` shows a generic error.
 */
export function runServerAction<A, E>(
	name: string,
	effect: Effect.Effect<A, E>,
): Promise<ActionResult<ActionData<A>>> {
	type Result = ActionResult<ActionData<A>>;
	const program = effect.pipe(
		Effect.map((data): Result =>
			data === undefined
				? { ok: true }
				: { ok: true, data: data as ActionData<A> },
		),
		Effect.tap(() => Effect.annotateCurrentSpan("split.action.outcome", "ok")),
		Effect.catch((error) => {
			if (!isRejection(error)) return Effect.fail(error);
			const reason =
				error._tag === "NotAuthenticated" ? NOT_AUTHENTICATED : error.reason;
			return Effect.annotateCurrentSpan({
				"split.action.outcome": "rejected",
				"split.action.rejection_reason": reason,
			}).pipe(
				Effect.andThen(
					Effect.logInfo("Action rejected").pipe(
						Effect.annotateLogs({ "split.action.rejection_reason": reason }),
					),
				),
				Effect.as<Result>({ ok: false, error: reason }),
			);
		}),
		Effect.tapCause((cause) =>
			Effect.annotateCurrentSpan("split.action.outcome", "error").pipe(
				Effect.andThen(Effect.logError("Action failed", cause)),
			),
		),
		Effect.annotateLogs({ "split.action": name }),
		Effect.withSpan(`action ${name}`, {
			kind: "server",
			attributes: { "split.action": name },
		}),
	);
	return runEffect(program);
}
