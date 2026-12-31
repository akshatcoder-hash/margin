/**
 * Idle prewarm: after the isolate has been idle, one fresh context with the
 * trusted render bundle is prepared and consumed once by the next render.
 * Serial by design — module state (prepared slot, counters) is shared.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
    configureSandboxPrewarmForTests,
    renderMdxInSandbox,
    sandboxRenderStats,
    shutdownSandboxRender,
} from "@/lib/sandbox-render"

function compiledPage(expression: string): string {
    return [
        "const { jsx: _jsx, jsxs: _jsxs } = arguments[0];",
        "function _createMdxContent(props) {",
        '  const _components = { p: "p", ...props.components };',
        `  return _jsx(_components.p, { children: ${expression} });`,
        "}",
        "return { default: function MDXContent(props = {}) { return _jsx(_createMdxContent, props); } };",
    ].join("\n")
}

const request = new Request("http://sandbox.test/guide")
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
let seq = 0

function renderPage(expression: string, cacheKey?: string) {
    seq += 1
    return renderMdxInSandbox({
        compiledJs: compiledPage(expression),
        pageUrl: `/prewarm/${seq}`,
        cacheKey: cacheKey ?? `prewarm-${seq}`,
        variations: null,
        request,
    })
}

describe("sandbox idle prewarm", () => {
    beforeEach(async () => {
        await shutdownSandboxRender()
        configureSandboxPrewarmForTests({ idleMs: 1 })
    })
    afterEach(async () => {
        configureSandboxPrewarmForTests({ idleMs: null })
        await shutdownSandboxRender()
    })

    test("idle prepares one context and the next render consumes it once", async () => {
        const first = await renderPage('"first"')
        expect(first).toMatchObject({ ok: true })
        await sleep(30)
        const ready = sandboxRenderStats().prewarm
        expect(ready.ready).toBe(true)
        expect(ready.prepared - ready.consumed).toBe(1)

        const before = sandboxRenderStats()
        const second = await renderPage('"second"')
        const after = sandboxRenderStats()
        expect(second).toMatchObject({ ok: true })
        if (second.ok) expect(second.html).toContain("<p>second</p>")
        expect(after.prewarm.consumed - before.prewarm.consumed).toBe(1)
        expect(after.evaluations - before.evaluations).toBe(1)

        // No second context was prepared while the render was running.
        await sleep(5)
        expect(
            sandboxRenderStats().prewarm.consumed - before.prewarm.consumed,
        ).toBe(1)
    })

    test("a render inside the idle window cancels the pending timer", async () => {
        configureSandboxPrewarmForTests({ idleMs: 30 })
        await renderPage('"a"')
        const before = sandboxRenderStats().prewarm
        await renderPage('"b"')
        const after = sandboxRenderStats().prewarm
        expect(after.canceled).toBeGreaterThan(before.canceled)
        expect(after.ready).toBe(false)
    })

    test("a prewarmed context never carries site globals into the next page", async () => {
        const leak = await renderPage(
            '(() => { globalThis.__prewarmLeak = "leaked"; return "set" })()',
        )
        expect(leak.ok).toBe(true)
        await sleep(30)
        expect(sandboxRenderStats().prewarm.ready).toBe(true)
        const clean = await renderPage(
            "String(typeof globalThis.__prewarmLeak)",
        )
        expect(clean).toMatchObject({ ok: true })
        if (clean.ok) expect(clean.html).toContain("<p>undefined</p>")
    })

    test("a timed-out render disposes the isolate and the next render recovers", async () => {
        await renderPage('"warm"')
        const timedOut = await renderPage("(() => { while (true) {} })()")
        expect(timedOut).toMatchObject({ ok: false, reason: "timeout" })
        const recovered = await renderPage('"after timeout"')
        expect(recovered).toMatchObject({ ok: true })
        if (recovered.ok)
            expect(recovered.html).toContain("<p>after timeout</p>")
    })

    test("shutdown releases a prepared context and counts it unused", async () => {
        await renderPage('"x"')
        await sleep(30)
        const before = sandboxRenderStats().prewarm
        expect(before.ready).toBe(true)
        await shutdownSandboxRender()
        const after = sandboxRenderStats().prewarm
        expect(after.ready).toBe(false)
        expect(after.unused - before.unused).toBe(1)
    })

    test("output is identical with prewarm enabled and disabled", async () => {
        const expression = '"same " + ("out" + "put")'
        configureSandboxPrewarmForTests({ idleMs: null })
        const off = await renderPage(expression, "same-key")
        configureSandboxPrewarmForTests({ idleMs: 1 })
        await renderPage('"warm"')
        await sleep(30)
        const on = await renderPage(expression, "same-key")
        expect(on).toEqual(off)
    })
})
