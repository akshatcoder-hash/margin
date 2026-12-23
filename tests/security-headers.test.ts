import { beforeEach, expect, it, vi } from "vitest"
import { z } from "zod"

const seams = vi.hoisted((): { startConfig: unknown } => ({
    startConfig: undefined,
}))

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
    getRequest: () => new Request("https://docs.test.invalid/"),
}))
vi.mock("#docs-extensions", () => ({
    extensions: { requestPolicy: () => ({ hstsPreload: false }) },
}))
vi.mock("@/instrument", () => ({ captureException: () => undefined }))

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

beforeEach(() => {
    seams.startConfig = undefined
    vi.resetModules()
})

async function securityHeadersMiddleware() {
    await import("../src/start")
    const config = z
        .object({ requestMiddleware: z.array(z.unknown()).min(3) })
        .parse(seams.startConfig)
    return middlewareSchema.parse(config.requestMiddleware[2])
}

it("preserves a response's existing content security policy", async () => {
    const middleware = await securityHeadersMiddleware()
    const routeCsp = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    const response = new Response("image", {
        headers: {
            "Content-Type": "image/svg+xml",
            "Content-Security-Policy": routeCsp,
        },
    })

    const result = z.object({ response: z.instanceof(Response) }).parse(
        await middleware.options.server({
            next: async () => ({ response }),
            request: new Request("https://docs.test.invalid/_assets/abc"),
        }),
    )
    expect(result.response.headers.get("Content-Security-Policy")).toBe(
        routeCsp,
    )
})

it("stamps the baseline policy when the response has none", async () => {
    const middleware = await securityHeadersMiddleware()
    const response = new Response("page")

    const result = z.object({ response: z.instanceof(Response) }).parse(
        await middleware.options.server({
            next: async () => ({ response }),
            request: new Request("https://docs.test.invalid/guide"),
        }),
    )
    expect(result.response.headers.get("Content-Security-Policy")).toBe(
        "frame-ancestors 'none'",
    )
})
