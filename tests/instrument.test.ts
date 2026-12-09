/**
 * captureException (src/instrument.ts) against a local stand-in for PostHog:
 * the framework's real posthog-node client sends there, so these see what
 * would leave the process, scrubbed by the client's beforeSend. Each case
 * loads the module fresh, because whether it reports is decided at load from
 * POSTHOG_KEY and the deployment environment.
 */
import { createServer, type Server } from "node:http"
import { gunzipSync } from "node:zlib"
import { notFound } from "@tanstack/react-router"
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest"
import { z } from "zod"

const exceptionSchema = z.object({
    event: z.literal("$exception"),
    properties: z.looseObject({
        $exception_list: z.array(z.looseObject({ value: z.string() })),
    }),
})
const batchSchema = z.object({ batch: z.array(z.looseObject({})) })

const exceptions: z.infer<typeof exceptionSchema>[] = []
let sink: Server
let sinkUrl = ""

beforeAll(async () => {
    sink = createServer((request, response) => {
        const chunks: Buffer[] = []
        request.on("data", (chunk: Buffer) => chunks.push(chunk))
        request.on("end", () => {
            const raw = Buffer.concat(chunks)
            const body =
                request.headers["content-encoding"] === "gzip"
                    ? gunzipSync(raw)
                    : raw
            const batch = batchSchema.safeParse(
                JSON.parse(body.toString("utf8") || "{}"),
            )
            for (const event of batch.success ? batch.data.batch : []) {
                const exception = exceptionSchema.safeParse(event)
                if (exception.success) exceptions.push(exception.data)
            }
            response.writeHead(200, { "content-type": "application/json" })
            response.end('{"status":"ok"}')
        })
    })
    await new Promise<void>((done) => sink.listen(0, "127.0.0.1", done))
    const { port } = z.object({ port: z.number() }).parse(sink.address())
    sinkUrl = `http://127.0.0.1:${port}`
})

afterEach(() => {
    exceptions.length = 0
    globalThis.__frameworkPostHogClient = undefined
    vi.unstubAllEnvs()
})

afterAll(async () => {
    await new Promise<void>((done) => sink.close(() => done()))
})

/** A fresh instrument module, loaded as a deployment of `environment`
 *  whose POSTHOG_KEY is `key`, sending to the local sink. */
async function load(environment: string, key = "phc_instrument_test") {
    vi.stubEnv("POSTHOG_KEY", key)
    vi.stubEnv("POSTHOG_HOST", sinkUrl)
    vi.stubEnv("VERCEL_ENV", environment)
    vi.resetModules()
    return import("../src/instrument")
}

/** What arrived, sorted: separate captures are sent in parallel, so their
 *  arrival order means nothing. */
const messages = () =>
    exceptions.map((event) => event.properties.$exception_list[0]?.value).sort()

/** Report `marker` last and wait for it: whatever was reported before it
 *  has had its chance to arrive. */
async function settle(
    captureException: (error: unknown) => void,
    marker: string,
): Promise<void> {
    captureException(new Error(marker))
    await vi.waitFor(() => expect(messages()).toContain(marker), {
        timeout: 5_000,
    })
    await new Promise((done) => setTimeout(done, 200))
}

function failedLogin(code: string): Error {
    return new Error("Failed query: select 1", {
        cause: Object.assign(
            new Error("password authentication failed for user 'neondb_owner'"),
            { code },
        ),
    })
}

it("reports an error with its request's URL, scrubbed and without the query", async () => {
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "abc123")
    const { captureException } = await load("preview")

    captureException(new Error("upstream refused token=SECRET"), {
        request: new Request(
            "https://docs.test.invalid/invite/INVITE?q=SECRET",
        ),
    })

    await vi.waitFor(() => expect(exceptions).toHaveLength(1), {
        timeout: 5_000,
    })
    expect(exceptions[0]?.properties).toMatchObject({
        service: "margin",
        environment: "preview",
        release: "abc123",
        method: "GET",
        $current_url: "https://docs.test.invalid/invite/[redacted]",
    })
    expect(messages()).toEqual(["upstream refused token=[redacted]"])
    // Stack frames carry source lines (this test's own), not request data.
    const { $exception_list: _frames, ...properties } =
        exceptions[0]?.properties ?? {}
    expect(JSON.stringify(properties)).not.toContain("SECRET")
    expect(JSON.stringify(properties)).not.toContain("INVITE")
})

it("drops TanStack control flow and a client that disconnected", async () => {
    const { captureException } = await load("production")

    captureException(notFound())
    captureException(new Response("Not Found", { status: 404 }))
    captureException(
        Object.assign(new Error("aborted"), { code: "ECONNRESET" }),
    )
    // Positive control: the same message without the abort's code is kept.
    captureException(new Error("aborted"))
    await settle(captureException, "control-flow marker")

    expect(messages()).toEqual(["aborted", "control-flow marker"])
})

it("drops a preview database login a deleted Neon branch rejects", async () => {
    const { captureException } = await load("preview")

    captureException(failedLogin("28P02"))
    captureException(failedLogin("28P01"))
    await settle(captureException, "preview login marker")

    expect(messages()).toEqual([
        "Failed query: select 1",
        "preview login marker",
    ])
})

it("reports a production database login the role rejects", async () => {
    const { captureException } = await load("production")

    captureException(failedLogin("28P01"))
    await settle(captureException, "production login marker")

    expect(messages()).toEqual([
        "Failed query: select 1",
        "production login marker",
    ])
})

it("reports an error once per request that throws it", async () => {
    const { captureException, withRequestReports } = await load("preview")
    // A memoized lookup failure: one object, thrown by every request while
    // the failure is cached.
    const error = new Error("seen by the middleware and the server entry")

    // One request: the error middleware and the server entry both see it.
    withRequestReports(() => {
        captureException(error)
        captureException(error)
    })
    // The next request throws the same object and is reported again.
    withRequestReports(() => captureException(error))
    await settle(captureException, "dedupe marker")

    expect(messages()).toEqual([
        "dedupe marker",
        "seen by the middleware and the server entry",
        "seen by the middleware and the server entry",
    ])
})

it.each([
    { case: "without POSTHOG_KEY", environment: "preview", key: "" },
    {
        case: "from local development",
        environment: "development",
        key: "phc_instrument_test",
    },
])("reports nothing $case", async ({ environment, key }) => {
    const silent = await load(environment, key)
    silent.captureException(new Error("never sent"))

    // Positive control: a reporting deployment's error reaches the same sink
    // in the time the silent one had.
    const reporting = await load("preview")
    await settle(reporting.captureException, "reporting marker")

    expect(messages()).toEqual(["reporting marker"])
})
