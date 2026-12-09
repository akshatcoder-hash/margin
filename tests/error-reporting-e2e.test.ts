/**
 * A request that fails in the built server reaches PostHog error tracking
 * through TanStack Start's real routing: a page render, a file route and an
 * API route, each reported once, with its URL. The server's database is
 * unreachable, so the site lookup every request starts with fails; the
 * default extension memoizes that failure and rethrows the same error to
 * every request while it is cached, and each of those requests must still
 * be reported. Run by `bun run test:e2e`, which builds the server; it needs
 * no database.
 */

import { type ChildProcess, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { gunzipSync } from "node:zlib"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"

const SERVER_ENTRY = ".output/server/index.mjs"

const exceptionSchema = z.object({
    event: z.literal("$exception"),
    properties: z.looseObject({
        $current_url: z.string(),
        $exception_list: z.array(z.looseObject({ value: z.string() })),
    }),
})
const batchSchema = z.object({ batch: z.array(z.looseObject({})) })

/** Listen on a free local port and return it. */
async function listen(server: Server): Promise<number> {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    return z.object({ port: z.number() }).parse(server.address()).port
}

describe.skipIf(!existsSync(SERVER_ENTRY))("error reporting", () => {
    const reported: string[] = []
    let sink: Server
    let child: ChildProcess
    let baseUrl = ""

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
                    if (exception.success)
                        reported.push(
                            new URL(exception.data.properties.$current_url)
                                .pathname,
                        )
                }
                response.writeHead(200, { "content-type": "application/json" })
                response.end('{"status":"ok"}')
            })
        })
        const sinkPort = await listen(sink)

        const probe = createServer()
        const port = await listen(probe)
        await new Promise<void>((done) => probe.close(() => done()))
        baseUrl = `http://127.0.0.1:${port}`
        child = spawn("node", [SERVER_ENTRY], {
            env: {
                PATH: process.env.PATH,
                PORT: String(port),
                HOST: "127.0.0.1",
                SITE_ORIGIN: baseUrl,
                // Nothing listens on port 1: every site lookup fails.
                DATABASE_URL: "postgres://margin:margin@127.0.0.1:1/margin",
                POSTHOG_KEY: "phc_error_reporting_e2e",
                POSTHOG_HOST: `http://127.0.0.1:${sinkPort}`,
                VERCEL_ENV: "production",
                DOCS_CANONICAL_REDIRECT: "0",
            },
            stdio: "ignore",
        })
        const deadline = Date.now() + 30_000
        for (;;) {
            try {
                // Any answer means the listener is up; the failures it
                // reports are what the test reads, so it waits for this one.
                await fetch(`${baseUrl}/ready-probe`)
                break
            } catch {
                // still booting
            }
            if (child.exitCode !== null || Date.now() > deadline)
                throw new Error("built server did not become ready")
            await new Promise((done) => setTimeout(done, 250))
        }
        // The probe's own failure is reported too; wait for it so the test
        // counts only its own requests.
        const reportedBy = Date.now() + 10_000
        while (!reported.includes("/ready-probe")) {
            if (Date.now() > reportedBy)
                throw new Error(
                    "the readiness probe's failure was never reported",
                )
            await new Promise((done) => setTimeout(done, 100))
        }
    }, 60_000)

    afterAll(async () => {
        await new Promise<void>((done) => {
            if (child.exitCode !== null) return done()
            child.once("exit", () => done())
            child.kill("SIGTERM")
        })
        await new Promise<void>((done) => sink.close(() => done()))
    })

    it("reports a page render, a file route and an API route that fail, each once per request", async () => {
        const paths = ["/quickstart", "/llms.txt", "/api/search", "/quickstart"]
        for (const path of paths) {
            const response = await fetch(`${baseUrl}${path}`)
            // Positive control: every request really failed.
            expect(response.status).toBe(500)
        }

        await expect
            .poll(() => reported.filter((path) => path !== "/ready-probe"), {
                timeout: 10_000,
            })
            .toHaveLength(paths.length)
        // A moment for anything reported twice to arrive too.
        await new Promise((done) => setTimeout(done, 1_000))
        expect(
            reported.filter((path) => path !== "/ready-probe").sort(),
        ).toEqual([...paths].sort())
    })
})
