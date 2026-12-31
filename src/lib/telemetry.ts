import { AsyncLocalStorage } from "node:async_hooks";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import {
	Cause,
	Effect,
	Exit,
	Layer,
	Logger,
	Option,
	Predicate,
	References,
	Tracer,
} from "effect";

/**
 * Telemetry is owned by Cloudflare Workers Observability:
 *
 * - Effect spans are mirrored into Workers Traces (`ctx.tracing`), so they
 *   nest with Cloudflare's automatic fetch/D1 spans in one waterfall.
 * - Effect logs are written to the console as structured objects, which
 *   Workers Logs indexes field by field.
 * - Cloudflare exports both to the OTLP collector configured as
 *   observability destinations in `alchemy.run.ts`. Nothing is exported from
 *   the Worker itself, so there is no exporter to flush.
 *
 * Outside workerd (`next dev`, `next build`) there is no `ctx.tracing`;
 * spans stay Effect-local and logs go to the local console.
 */

type CloudflareTracing = ExecutionContext["tracing"];
type CloudflareSpan = ReturnType<CloudflareTracing["startSpan"]>;
type SpanOptions = Parameters<Tracer.Tracer["span"]>[0];
type RunInContext = ReturnType<typeof AsyncLocalStorage.snapshot>;

/** An async-context snapshot and the Cloudflare span active inside it. */
interface AsyncContext {
	readonly run: RunInContext;
	readonly activeSpanId: string | undefined;
}

function currentTracing(): CloudflareTracing | undefined {
	try {
		const tracing = getCloudflareContext().ctx.tracing as
			| CloudflareTracing
			| undefined;
		return typeof tracing?.startActiveSpan === "function" ? tracing : undefined;
	} catch {
		return undefined;
	}
}

/**
 * An Effect span backed by a Cloudflare span. Scalar attributes and failure
 * status are forwarded; events and links stay Effect-local.
 */
class MirroredSpan extends Tracer.NativeSpan {
	constructor(
		options: SpanOptions,
		readonly asyncContext: AsyncContext,
		readonly cloudflareSpan?: CloudflareSpan,
	) {
		// An invocation Cloudflare isn't tracing (traces disabled or sampled
		// out) marks the span unsampled, so descendants skip Cloudflare.
		super({
			...options,
			sampled: options.sampled && (cloudflareSpan?.isTraced ?? false),
		});
	}

	override attribute(key: string, value: unknown): void {
		super.attribute(key, value);
		if (
			Predicate.isString(value) ||
			Predicate.isNumber(value) ||
			Predicate.isBoolean(value)
		) {
			this.cloudflareSpan?.setAttribute(key, value);
		}
	}

	override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
		super.end(endTime, exit);
		const outcome = Exit.isSuccess(exit)
			? "success"
			: Cause.hasInterruptsOnly(exit.cause)
				? "interrupted"
				: "failure";
		this.cloudflareSpan?.setAttribute("effect.exit", outcome);
		// Only failures are errors; Cloudflare treats `ok` as final, so success
		// is left `unset`.
		if (Exit.isFailure(exit) && outcome === "failure") {
			this.cloudflareSpan?.setStatus({
				code: "error",
				message: Cause.prettyErrors(exit.cause)[0]?.message,
			});
		}
		this.cloudflareSpan?.end();
	}
}

/**
 * A Tracer that mirrors Effect spans into Workers Traces via
 * `tracing.startActiveSpan`. Adapted from Alchemy's `Cloudflare.Telemetry()`
 * tracer, which only installs itself on Effect-native Workers.
 *
 * Each span captures the async context it was started in, and fibers run
 * their work inside their span's context, so platform spans (D1, fetch)
 * started by that work nest under the Effect span. Must be built per
 * request: it captures the invocation's async context.
 */
function makeCloudflareTracer(tracing: CloudflareTracing): Tracer.Tracer {
	const activeSpanId = () => tracing.getActiveSpan()?.spanContext().spanId;
	const capture = (): AsyncContext => ({
		run: AsyncLocalStorage.snapshot(),
		activeSpanId: activeSpanId(),
	});
	const invocationContext = capture();
	const contextFor = (span: Tracer.AnySpan | undefined): AsyncContext => {
		while (span?._tag === "Span") {
			if (span instanceof MirroredSpan) return span.asyncContext;
			span = Option.getOrUndefined(span.parent);
		}
		return invocationContext;
	};
	// Only switch async context when a different Cloudflare span is active,
	// so stores entered since the snapshot stay visible otherwise.
	const enter = <A>(context: AsyncContext, f: () => A): A =>
		activeSpanId() === context.activeSpanId ? f() : context.run(f);

	return Tracer.make({
		span(options) {
			const parentContext = options.root
				? invocationContext
				: contextFor(Option.getOrUndefined(options.parent));
			if (!options.sampled) {
				return new MirroredSpan(options, parentContext);
			}
			return enter(parentContext, () =>
				tracing.startActiveSpan(
					options.name,
					(span) => new MirroredSpan(options, capture(), span),
				),
			);
		},
		context(primitive, fiber) {
			return enter(contextFor(fiber.cache.span), () =>
				primitive["~effect/Effect/evaluate"](fiber),
			);
		},
	});
}

function cloudflareSpanContext(span: Tracer.AnySpan | undefined) {
	while (span?._tag === "Span") {
		if (span instanceof MirroredSpan && span.cloudflareSpan) {
			return span.cloudflareSpan.isTraced
				? span.cloudflareSpan.spanContext()
				: undefined;
		}
		span = Option.getOrUndefined(span.parent);
	}
	return undefined;
}

/**
 * Writes each log as one structured object (message, level, annotations,
 * trace/span ids, error) so Workers Logs indexes the fields and the OTLP
 * log export carries them as attributes.
 */
const structuredConsoleLogger = Logger.make<unknown, void>(
	({ message, logLevel, cause, fiber }) => {
		const messages = Array.isArray(message) ? message : [message];
		const spanContext = cloudflareSpanContext(fiber.cache.span);
		const entry: Record<string, unknown> = {
			message: messages
				.map((part) => (typeof part === "string" ? part : JSON.stringify(part)))
				.join(" "),
			level: logLevel,
			...fiber.getRef(References.CurrentLogAnnotations),
			...(spanContext && {
				trace_id: spanContext.traceId,
				span_id: spanContext.spanId,
			}),
			...(cause.reasons.length > 0 && { error: Cause.pretty(cause) }),
		};
		switch (logLevel) {
			case "Fatal":
			case "Error":
				console.error(entry);
				break;
			case "Warn":
				console.warn(entry);
				break;
			case "Debug":
			case "Trace":
				console.debug(entry);
				break;
			default:
				console.info(entry);
		}
	},
);

function telemetryLayer() {
	const loggers = Logger.layer([structuredConsoleLogger]);
	const tracing = currentTracing();
	if (!tracing) return loggers;
	return Layer.merge(
		loggers,
		Layer.succeed(Tracer.Tracer, makeCloudflareTracer(tracing)),
	);
}

/**
 * Runs an Effect for the current request with the Cloudflare tracer and the
 * structured console logger installed.
 *
 * Failures are rethrown as the squashed cause (the original error for
 * defects), so callers see the same errors they would from plain async code.
 */
export async function runEffect<A, E>(
	effect: Effect.Effect<A, E>,
): Promise<A> {
	const exit = await Effect.runPromiseExit(
		Effect.provide(effect, telemetryLayer()),
	);
	if (Exit.isSuccess(exit)) return exit.value;
	throw Cause.squash(exit.cause);
}

/**
 * Logs an info-level event with structured attributes.
 */
export const logEvent = (
	message: string,
	attributes: Record<string, unknown> = {},
) => Effect.logInfo(message).pipe(Effect.annotateLogs(attributes));
