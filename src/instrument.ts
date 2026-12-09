import { AsyncLocalStorage } from "node:async_hooks"
import { trace } from "@opentelemetry/api"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { resourceFromAttributes } from "@opentelemetry/resources"
import {
    BatchSpanProcessor,
    ParentBasedSampler,
    type SpanProcessor,
    TraceIdRatioBasedSampler,
} from "@opentelemetry/sdk-trace-base"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import { isNotFound } from "@tanstack/react-router"
import { waitUntil } from "@vercel/functions"
import { literal, object, safeParse } from "zod/mini"
import { agentConfig } from "@/lib/agent.config"
import { posthogClient } from "@/lib/observability"
import {
    isDatabaseLoginRejected,
    redactUrl,
    scrubSpan,
} from "@/types/telemetry-scrub"
import { deploymentEnvironment, env } from "./env"

// Errors and spans go to the PostHog project analytics already reports to
// (POSTHOG_KEY, POSTHOG_HOST): errors through observability.ts's posthog-node
// client, spans over OTLP. Without a key nothing is sent, and local
// development stays silent either way.
const reporting =
    agentConfig.observability.posthogKey !== "" &&
    deploymentEnvironment !== "development"

/** Node's abortIncoming rejection when the browser closes the socket
 * mid-request (navigation, tab close): the client left, nothing failed. */
const clientAbortSchema = object({
    code: literal("ECONNRESET"),
    message: literal("aborted"),
})

/** The errors the current request has reported: the error middleware and
 *  the server entry can both see one thrown value. Per request, not per
 *  process, because a lookup that memoizes its failure (the default
 *  extension's site cache) throws the same object at every request for a
 *  while, and each of those requests failed. */
const requestReports = new AsyncLocalStorage<WeakSet<object>>()

/** Run one request's handling, so captureException reports each thrown
 *  value once for it (server.ts). */
export function withRequestReports<T>(callback: () => T): T {
    return requestReports.run(new WeakSet(), callback)
}

/**
 * Report an error to PostHog error tracking, with the request it broke when
 * there is one. Delivery runs in waitUntil, so the caller needs no flush.
 *
 * TanStack control flow that reaches a catch is no error: notFound()
 * objects and thrown Responses, redirects among them (llmMiddleware's 307,
 * start.ts's 404), are intended request outcomes. Outside production, a
 * database that rejects the login role (pg 28000/28P01) is usually a preview
 * whose database branch was deleted with its pull request; in a production
 * deployment the same signal is an outage and is reported. A client that
 * disconnects mid-request is no error.
 */
export function captureException(
    error: unknown,
    context: {
        request?: Request
        level?: "warning" | "error"
        properties?: Record<string, unknown>
    } = {},
): void {
    const client = reporting ? posthogClient() : undefined
    if (
        !client ||
        isNotFound(error) ||
        error instanceof Response ||
        safeParse(clientAbortSchema, error).success ||
        (deploymentEnvironment !== "production" &&
            isDatabaseLoginRejected(error))
    )
        return
    const reported = requestReports.getStore()
    if (reported && typeof error === "object" && error !== null) {
        if (reported.has(error)) return
        reported.add(error)
    }
    const { request } = context
    waitUntil(
        client
            .captureExceptionImmediate(error, {
                // An error never creates or updates a person profile.
                options: { process_person_profile: false },
                level: context.level ?? "error",
                properties: {
                    service: "margin",
                    environment: deploymentEnvironment,
                    ...(env.VERCEL_GIT_COMMIT_SHA
                        ? { release: env.VERCEL_GIT_COMMIT_SHA }
                        : {}),
                    // The URL without its query: the query is input.
                    ...(request
                        ? {
                              $current_url: redactUrl(
                                  request.url.replace(/[?#].*$/, ""),
                              ),
                              method: request.method,
                          }
                        : {}),
                    ...context.properties,
                },
            })
            .catch(() => undefined),
    )
}

declare global {
    var __frameworkTracerProvider: NodeTracerProvider | undefined
}

/**
 * Register the tracer provider that sends this server's spans to PostHog:
 * each request's span (server.ts) and, inside the chat route, the AI SDK's
 * (registerAiTelemetry). 10% of production requests are kept and every
 * other deployment's. No outbound request carries the trace: the playground
 * proxy calls hosts a docs author chose. Call it before the handler serves
 * anything.
 */
export function startTracing(): void {
    if (!reporting || globalThis.__frameworkTracerProvider) return
    const { posthogKey, posthogHost } = agentConfig.observability
    const batch = new BatchSpanProcessor(
        new OTLPTraceExporter({
            url: `${posthogHost.replace(/\/+$/, "")}/i/v1/traces`,
            headers: { Authorization: `Bearer ${posthogKey}` },
        }),
    )
    const scrubbed: SpanProcessor = {
        onStart: () => {},
        onEnd: (span) => {
            scrubSpan(span)
            batch.onEnd(span)
        },
        forceFlush: () => batch.forceFlush(),
        shutdown: () => batch.shutdown(),
    }
    const provider = new NodeTracerProvider({
        resource: resourceFromAttributes({
            "service.name": "margin",
            "deployment.environment.name": deploymentEnvironment,
            ...(env.VERCEL_GIT_COMMIT_SHA
                ? { "service.version": env.VERCEL_GIT_COMMIT_SHA }
                : {}),
        }),
        sampler: new ParentBasedSampler({
            root: new TraceIdRatioBasedSampler(
                deploymentEnvironment === "production" ? 0.1 : 1,
            ),
        }),
        spanProcessors: [scrubbed],
    })
    // The context manager only: no propagator, so nothing reads or writes
    // trace headers.
    provider.register({ propagator: null })
    globalThis.__frameworkTracerProvider = provider
}

/** The tracer the framework's own spans come from. A no-op tracer until
 *  startTracing registers the provider. */
export function tracer() {
    return trace.getTracer("margin")
}

/**
 * Send the spans that ended, raced against 2 s: the exporter has no
 * timeout of its own. Never throws.
 */
export async function flushTelemetry(): Promise<void> {
    const provider = globalThis.__frameworkTracerProvider
    if (!provider) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        const flushed = await Promise.race([
            provider.forceFlush().then(() => true),
            new Promise<false>((resolve) => {
                timer = setTimeout(() => resolve(false), 2_000)
            }),
        ])
        if (!flushed) console.warn("Telemetry flush timed out")
    } catch (error) {
        console.warn("Telemetry flush failed", error)
    } finally {
        clearTimeout(timer)
    }
}

let aiTelemetry: Promise<void> | undefined

/**
 * Turn the chat route's AI SDK calls into spans. AI SDK v7 needs its OTel
 * integration to emit GenAI spans; it uses the global tracer, which
 * startTracing registered. Without it nothing loads. Call sites control
 * input/output capture with telemetry.recordInputs/recordOutputs.
 *
 * Only the chat route emits AI spans, so this loads the ai/otel stack on its
 * first request instead of on every cold start; await it before calling
 * `streamText`.
 */
export function registerAiTelemetry(): Promise<void> {
    aiTelemetry ??= (async () => {
        if (!globalThis.__frameworkTracerProvider) return
        const [{ OpenTelemetry }, { registerTelemetry }] = await Promise.all([
            import("@ai-sdk/otel"),
            import("ai"),
        ])
        registerTelemetry(new OpenTelemetry())
    })()
    return aiTelemetry
}
