/**
 * flushTelemetry (src/instrument.ts) drains the tracer provider that
 * startTracing registers, raced against 2 s because the OTLP exporter has
 * no timeout of its own, and never throws. A real provider runs here; only
 * its span processor stands in for the exporter.
 */
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import { afterEach, expect, it, vi } from "vitest"
import { flushTelemetry } from "../src/instrument"

/** Register a provider whose processor flushes as `forceFlush` does. */
function register(forceFlush: () => Promise<void>) {
    const flush = vi.fn(forceFlush)
    globalThis.__frameworkTracerProvider = new NodeTracerProvider({
        spanProcessors: [
            {
                onStart: () => {},
                onEnd: () => {},
                forceFlush: flush,
                shutdown: async () => {},
            },
        ],
    })
    return flush
}

afterEach(() => {
    globalThis.__frameworkTracerProvider = undefined
    vi.useRealTimers()
    vi.restoreAllMocks()
})

it("drains the provider quietly when the exporter answers", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
    const flush = register(async () => {})

    await flushTelemetry()

    expect(flush).toHaveBeenCalledOnce()
    expect(warning).not.toHaveBeenCalled()
})

it("reports a rejected flush without an unhandled rejection", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
    register(() => Promise.reject(new Error("exporter down")))

    await expect(flushTelemetry()).resolves.toBeUndefined()
    expect(warning).toHaveBeenCalledWith(
        "Telemetry flush failed",
        expect.anything(),
    )
})

it("gives up on a flush that never settles after 2 s", async () => {
    vi.useFakeTimers()
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
    register(() => new Promise<void>(() => {}))

    let settled = false
    const flushed = flushTelemetry().then(() => {
        settled = true
    })
    await vi.advanceTimersByTimeAsync(1_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await flushed

    expect(settled).toBe(true)
    expect(warning).toHaveBeenCalledWith("Telemetry flush timed out")
})

it("does nothing before startTracing registers a provider", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})

    await expect(flushTelemetry()).resolves.toBeUndefined()
    expect(warning).not.toHaveBeenCalled()
})
