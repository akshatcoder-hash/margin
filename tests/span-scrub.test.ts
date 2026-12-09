/**
 * A span leaves the process redacted: startTracing's processor runs
 * scrubSpan (src/types/telemetry-scrub.ts) on the SDK's own span object
 * before the OTLP exporter serializes it, so this exports one through the
 * real provider to a local collector standing in for POSTHOG_HOST and reads
 * what arrived.
 */
import { createServer, type Server } from "node:http"
import { SpanStatusCode } from "@opentelemetry/api"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { z } from "zod"

const bodies: string[] = []
let collector: Server
let collectorUrl = ""

beforeAll(async () => {
    collector = createServer((request, response) => {
        const chunks: Buffer[] = []
        request.on("data", (chunk: Buffer) => chunks.push(chunk))
        request.on("end", () => {
            if (request.url === "/i/v1/traces")
                bodies.push(Buffer.concat(chunks).toString("utf8"))
            response.writeHead(200, { "content-type": "application/json" })
            response.end("{}")
        })
    })
    await new Promise<void>((done) => collector.listen(0, "127.0.0.1", done))
    const { port } = z.object({ port: z.number() }).parse(collector.address())
    collectorUrl = `http://127.0.0.1:${port}`
})

afterAll(async () => {
    await globalThis.__frameworkTracerProvider?.shutdown()
    vi.unstubAllEnvs()
    await new Promise<void>((done) => collector.close(() => done()))
})

it("redacts tokens from an exported span's name, attributes, events, links and status", async () => {
    vi.stubEnv("POSTHOG_KEY", "phc_span_scrub_test")
    vi.stubEnv("POSTHOG_HOST", collectorUrl)
    vi.stubEnv("VERCEL_ENV", "preview")
    vi.resetModules()
    const { flushTelemetry, startTracing, tracer } = await import(
        "../src/instrument"
    )
    startTracing()

    const span = tracer().startSpan("GET /invite/NAMESECRET", {
        attributes: {
            "url.full": "https://docs.test.invalid/guide?token=URLSECRET",
            "http.request.header.authorization": "Bearer HEADERSECRET",
            "docs.kept": "visible-attribute",
        },
        links: [
            {
                context: {
                    traceId: "0af7651916cd43dd8448eb211c80319c",
                    spanId: "b7ad6b7169203331",
                    traceFlags: 1,
                },
                attributes: { password: "LINKSECRET" },
            },
        ],
    })
    span.addEvent("exception", { "exception.message": "token=EVENTSECRET" })
    span.setStatus({
        code: SpanStatusCode.ERROR,
        message: "refused password=STATUSSECRET",
    })
    span.end()
    await flushTelemetry()

    await vi.waitFor(() => expect(bodies.join("\n")).toContain("/invite/"), {
        timeout: 5_000,
    })
    const exported = bodies.join("\n")
    // Positive control first: the span, its plain attribute and the redaction
    // marker all arrived, so the absences below are the scrub's doing.
    expect(exported).toContain("GET /invite/[redacted]")
    expect(exported).toContain("visible-attribute")
    expect(exported).toContain("refused password=[redacted]")
    for (const secret of [
        "NAMESECRET",
        "URLSECRET",
        "HEADERSECRET",
        "LINKSECRET",
        "EVENTSECRET",
        "STATUSSECRET",
    ])
        expect(exported).not.toContain(secret)
})
