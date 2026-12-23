import { expect, test } from "vitest"
import { renderMdxInSandbox } from "@/lib/sandbox-render"

function compiledPage(paragraphExpression: string): string {
    return [
        "const { jsx: _jsx, jsxs: _jsxs } = arguments[0];",
        "function _createMdxContent(props) {",
        '  const _components = { h2: "h2", p: "p", ...props.components };',
        '  return _jsxs("div", { children: [',
        '    _jsx(_components.h2, { id: "hello", children: "Hello" }),',
        `    _jsx(_components.p, { children: ${paragraphExpression} }),`,
        "  ] });",
        "}",
        "return { default: function MDXContent(props = {}) { return _jsx(_createMdxContent, props); } };",
    ].join("\n")
}

const request = new Request("http://sandbox.test/guide")

function settleWithin<T>(promise: Promise<T>, ms: number) {
    let timer: ReturnType<typeof setTimeout> | undefined
    return Promise.race([
        promise.then(
            (value) => ({ settled: "value" as const, value }),
            (error) => ({ settled: "error" as const, error }),
        ),
        new Promise<{ settled: "timeout" }>((resolve) => {
            timer = setTimeout(() => resolve({ settled: "timeout" }), ms)
        }),
    ]).finally(() => clearTimeout(timer))
}

test("a timed-out render cannot leave microtasks behind for the next render", async () => {
    const timedOut = await renderMdxInSandbox({
        compiledJs:
            "Promise.resolve().then(() => { const until = Date.now() + 1500; while (Date.now() < until) {} });\n" +
            "while (true) {}\n" +
            compiledPage('"timeout with leftover microtask"'),
        pageUrl: "/timeout-leftover",
        cacheKey: "v-queue:timeout-leftover",
        variations: null,
        request,
    })
    expect(timedOut).toMatchObject({ ok: false, reason: "timeout" })

    const started = Date.now()
    const followup = await renderMdxInSandbox({
        compiledJs: compiledPage('"after leftover microtask"'),
        pageUrl: "/after-leftover",
        cacheKey: "v-queue:after-leftover",
        variations: null,
        request,
    })
    expect(followup).toMatchObject({ ok: true })
    expect(Date.now() - started).toBeLessThan(1_000)
})

test("a thrown value cannot wedge the render queue", async () => {
    const first = await settleWithin(
        renderMdxInSandbox({
            compiledJs: compiledPage(
                "(() => { throw { get stack() { for (;;) {} } } })()",
            ),
            pageUrl: "/poisoned-throw",
            cacheKey: "v-queue:poisoned-throw",
            variations: null,
            request,
        }),
        2_000,
    )
    expect(first.settled).toBe("value")
    if (first.settled === "value")
        expect(first.value).toMatchObject({ ok: false, reason: "throw" })

    const followup = await settleWithin(
        renderMdxInSandbox({
            compiledJs: compiledPage('"after thrown value"'),
            pageUrl: "/after-thrown-value",
            cacheKey: "v-queue:after-thrown-value",
            variations: null,
            request,
        }),
        2_000,
    )
    expect(followup.settled).toBe("value")
    if (followup.settled === "value") {
        expect(followup.value).toMatchObject({ ok: true })
        if (followup.value.ok)
            expect(followup.value.html).toContain("after thrown value")
    }
})
