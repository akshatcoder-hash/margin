/**
 * With tracing on, a chat answer's AI SDK spans reach PostHog inside the
 * answer's `ai.docsChat` span, and that span names the answer, so an
 * operator can go from a docs_agent_feedback row's answer_id to its trace.
 * startTracing runs for real, exporting over OTLP to a local collector that
 * stands in for POSTHOG_HOST; the model is a mock. The rate limiter needs
 * DATABASE_URL; the docs context is DB-backed and mocked.
 */
import { randomUUID } from "node:crypto"
import { simulateReadableStream } from "ai"
import { MockLanguageModelV4 } from "ai/test"
import { like } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { hasDocsDb } from "./context"

/** What the collector received: each request's Authorization and body. */
const collector = await vi.hoisted(async () => {
    const { createServer } = await import("node:http")
    const received: { authorization: string | undefined; body: string }[] = []
    const server = createServer((request, response) => {
        const chunks: Buffer[] = []
        request.on("data", (chunk: Buffer) => chunks.push(chunk))
        request.on("end", () => {
            if (request.url === "/i/v1/traces")
                received.push({
                    authorization: request.headers.authorization,
                    body: Buffer.concat(chunks).toString("utf8"),
                })
            response.writeHead(200, { "content-type": "application/json" })
            response.end("{}")
        })
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    const address = server.address()
    if (!address || typeof address === "string")
        throw new Error("collector failed to bind")
    vi.stubEnv("POSTHOG_KEY", "phc_chat_trace_test")
    vi.stubEnv("POSTHOG_HOST", `http://127.0.0.1:${address.port}`)
    vi.stubEnv("AI_GATEWAY_API_KEY", "test-gateway-key")
    return { server, received }
})

vi.mock("ai", async (importOriginal) => {
    const actual = await importOriginal<typeof import("ai")>()
    return {
        ...actual,
        streamText: (
            options: Parameters<typeof actual.streamText>[0],
        ): ReturnType<typeof actual.streamText> =>
            actual.streamText({
                ...options,
                model: new MockLanguageModelV4({
                    doStream: async () => ({
                        stream: simulateReadableStream({
                            chunks: [
                                { type: "stream-start", warnings: [] },
                                { type: "text-start", id: "t" },
                                { type: "text-delta", id: "t", delta: "Hi." },
                                { type: "text-end", id: "t" },
                                {
                                    type: "finish",
                                    finishReason: {
                                        unified: "stop",
                                        raw: "stop",
                                    },
                                    usage: {
                                        inputTokens: {
                                            total: 1,
                                            noCache: 1,
                                            cacheRead: 0,
                                            cacheWrite: 0,
                                        },
                                        outputTokens: {
                                            total: 1,
                                            text: 1,
                                            reasoning: 0,
                                        },
                                    },
                                },
                            ],
                        }),
                    }),
                }),
            }),
    }
})

const SITE_ID = randomUUID()
vi.mock("@/lib/source", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/source")>()),
    resolveDocsContext: async () => ({
        siteId: "chat-trace",
        site: {
            id: SITE_ID,
            slug: "chat-trace",
            name: "Chat trace",
            description: "",
            repo: null,
            analyticsEnabled: false,
            webmcpEnabled: false,
        },
        versionId: null,
        config: null,
    }),
}))

const finishMetadata = z.object({
    type: z.literal("finish"),
    messageMetadata: z.object({ answerId: z.uuid() }),
})

const attributeSchema = z.object({
    key: z.string(),
    value: z.looseObject({ stringValue: z.string().optional() }),
})
const otlpSchema = z.object({
    resourceSpans: z.array(
        z.object({
            scopeSpans: z.array(
                z.object({
                    spans: z.array(
                        z.object({
                            traceId: z.string(),
                            name: z.string(),
                            attributes: z.array(attributeSchema).default([]),
                        }),
                    ),
                }),
            ),
        }),
    ),
})

/** Every span the collector received, its string attributes flattened. */
function exported() {
    return collector.received.flatMap(({ body }) =>
        otlpSchema
            .parse(JSON.parse(body))
            .resourceSpans.flatMap((resource) => resource.scopeSpans)
            .flatMap((scope) => scope.spans)
            .map((span) => ({
                name: span.name,
                traceId: span.traceId,
                attributes: Object.fromEntries(
                    span.attributes.map(({ key, value }) => [
                        key,
                        value.stringValue,
                    ]),
                ),
            })),
    )
}

// Outside the suite: the collector listens from load, whether or not the
// suite runs.
afterAll(async () => {
    await new Promise<void>((done) => collector.server.close(() => done()))
})

describe.skipIf(!hasDocsDb)("a chat answer's trace", () => {
    let answerId = ""

    beforeAll(async () => {
        const { startTracing, flushTelemetry } = await import("@/instrument")
        startTracing()
        if (!globalThis.__frameworkTracerProvider)
            throw new Error("tracing did not start")

        const { Route } = await import("@/routes/api.chat")
        const handlers = Route.options.server?.handlers
        if (!handlers || typeof handlers === "function")
            throw new Error("/api/chat declares no handler map")
        const post = handlers.POST
        if (typeof post !== "function")
            throw new Error("/api/chat declares no POST handler")
        const response = await post({
            request: new Request("http://placeholder.local/api/chat", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    messages: [
                        {
                            id: "m1",
                            role: "user",
                            parts: [{ type: "text", text: "Hi" }],
                        },
                    ],
                }),
            }),
            params: {},
            pathname: "/api/chat",
            context: undefined,
            next: vi.fn(),
        })
        if (!(response instanceof Response)) throw new Error("no Response")
        const finish = (await response.text())
            .split("\n")
            .filter((line) => line.startsWith("data: {"))
            .map((line) => finishMetadata.safeParse(JSON.parse(line.slice(6))))
            .find((parsed) => parsed.success)
        if (!finish?.success) throw new Error("no finish part names the answer")
        answerId = finish.data.messageMetadata.answerId
        await vi.waitFor(
            async () => {
                await flushTelemetry()
                expect(exported().map((span) => span.name)).toContain(
                    "ai.docsChat",
                )
            },
            { timeout: 10_000 },
        )
    }, 30_000)

    afterAll(async () => {
        await globalThis.__frameworkTracerProvider?.shutdown()
        const { db, schema } = await import("@/db")
        await db
            .delete(schema.publicRateLimit)
            .where(like(schema.publicRateLimit.key, `docs_chat:${SITE_ID}%`))
        vi.unstubAllEnvs()
    })

    it("sends the spans to POSTHOG_HOST with POSTHOG_KEY", () => {
        expect(collector.received.length).toBeGreaterThan(0)
        expect(
            collector.received.map(({ authorization }) => authorization),
        ).toEqual(collector.received.map(() => "Bearer phc_chat_trace_test"))
    })

    it("names the answer on its ai.docsChat span", () => {
        expect(
            exported().find((span) => span.name === "ai.docsChat")?.attributes[
                "docs.answer_id"
            ],
        ).toBe(answerId)
    })

    // registerAiTelemetry's @ai-sdk/otel integration: without it the AI SDK
    // emits no spans at all.
    it("ships the AI SDK's model-call span in the answer's trace", () => {
        const spans = exported()
        const answer = spans.find((span) => span.name === "ai.docsChat")
        expect(answer).toBeDefined()
        expect(
            spans.filter(
                (span) =>
                    span.traceId === answer?.traceId &&
                    span.attributes["gen_ai.operation.name"] === "chat",
            ),
        ).toEqual([
            expect.objectContaining({
                attributes: expect.objectContaining({
                    "gen_ai.request.model": "mock-model-id",
                }),
            }),
        ])
    })
})
