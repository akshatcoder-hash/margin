/**
 * Where errors are reported from (start.ts's error middlewares) and when the
 * build emits the server source maps scripts/upload-sourcemaps.ts sends
 * (vite.config.ts). The application modules start.ts imports load for real
 * (none of them queries at import time); only Start's registration, the
 * request getter and the reporting boundary are replaced.
 */
import { beforeEach, expect, it, vi } from "vitest"
import { z } from "zod"

const seams = vi.hoisted(
    (): {
        startConfig: unknown
        captured: { error: unknown; request: Request | undefined }[]
        request: Request
    } => ({
        startConfig: undefined,
        captured: [],
        request: new Request("https://docs.test.invalid/_serverFn/abc"),
    }),
)

vi.mock("@tanstack/react-start", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@tanstack/react-start")>()),
    createStart: (factory: () => unknown) => {
        const config = factory()
        seams.startConfig = config
        return config
    },
}))
vi.mock("@tanstack/react-start/server", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@tanstack/react-start/server")>()),
    getRequest: () => seams.request,
}))
vi.mock("@/instrument", () => ({
    captureException: (error: unknown, context?: { request?: Request }) => {
        seams.captured.push({ error, request: context?.request })
    },
}))

const middlewareSchema = z.object({
    options: z.object({
        server: z.custom<
            (args: {
                next: () => Promise<unknown>
                request: Request
            }) => Promise<unknown>
        >((value) => typeof value === "function"),
    }),
})
const startSchema = z.object({
    requestMiddleware: z.array(z.unknown()).min(2),
    functionMiddleware: z.array(z.unknown()).length(1),
})

beforeEach(() => {
    seams.startConfig = undefined
    seams.captured.length = 0
    vi.resetModules()
    vi.unstubAllEnvs()
})

/** start.ts's registration: its first request middleware and its one
 *  function middleware. */
async function registered() {
    await import("../src/start")
    const config = startSchema.parse(seams.startConfig)
    return {
        firstRequest: middlewareSchema.parse(config.requestMiddleware[0]),
        functions: middlewareSchema.parse(config.functionMiddleware[0]),
    }
}

it("reports what any request middleware or route throws, from the first middleware", async () => {
    const { firstRequest } = await registered()
    const request = new Request("https://docs.test.invalid/guide")

    // Positive control: a request that succeeds passes through unreported.
    await expect(
        firstRequest.options.server({ next: async () => "served", request }),
    ).resolves.toBe("served")
    expect(seams.captured).toEqual([])

    const failure = new Error("loader failed")
    await expect(
        firstRequest.options.server({
            next: async () => {
                throw failure
            },
            request,
        }),
    ).rejects.toBe(failure)
    expect(seams.captured).toEqual([{ error: failure, request }])
})

it("reports what a server function throws, with the request it runs in", async () => {
    const { functions } = await registered()

    await expect(
        functions.options.server({
            next: async () => "result",
            request: new Request("https://unused.invalid/"),
        }),
    ).resolves.toBe("result")
    expect(seams.captured).toEqual([])

    const failure = new Error("server function failed")
    await expect(
        functions.options.server({
            next: async () => {
                throw failure
            },
            request: new Request("https://unused.invalid/"),
        }),
    ).rejects.toBe(failure)
    expect(seams.captured).toEqual([{ error: failure, request: seams.request }])
})

const nitroSchema = z.object({
    nitro: z.looseObject({ sourcemap: z.boolean() }),
})

it("emits server source maps when the upload is configured", async () => {
    vi.stubEnv("HOG_PERSONAL_API_KEY", "phx_example")
    vi.stubEnv("HOG_PROJECT_ID", "1234")
    const { default: config } = await import("../vite.config")

    expect(nitroSchema.parse(config).nitro.sourcemap).toBe(true)
})

it.for(["HOG_PERSONAL_API_KEY", "HOG_PROJECT_ID"])(
    "emits no source maps when %s is unset",
    async (missing) => {
        vi.stubEnv("HOG_PERSONAL_API_KEY", "phx_example")
        vi.stubEnv("HOG_PROJECT_ID", "1234")
        vi.stubEnv(missing, "")
        const { default: config } = await import("../vite.config")

        expect(nitroSchema.parse(config).nitro.sourcemap).toBe(false)
    },
)
