import { afterAll, beforeAll, expect, test, vi } from "vitest"
import {
    configureSandboxPrewarmForTests,
    renderMdxInSandbox,
    SANDBOX_RENDER_HOST_DEADLINE_MS,
    SANDBOX_RENDER_TIMEOUT_MS,
    shutdownSandboxRender,
} from "@/lib/sandbox-render"

type HtmlOutput = { kind: "html"; html: string }

interface EvaluationState {
    compiledJs: string
    isolateId: number
    resolve: (output: HtmlOutput) => void
    reject: (error: unknown) => void
}

interface IsolateState {
    id: number
    isDisposed: boolean
    disposeCalls: number
}

const seams = vi.hoisted(() => {
    const evaluations: EvaluationState[] = []
    const isolates: IsolateState[] = []
    return { evaluations, isolates }
})

vi.mock("isolated-vm", () => {
    class FakeScript {
        run(): Promise<undefined> {
            return Promise.resolve(undefined)
        }
    }

    class FakeContext {
        constructor(private readonly isolate: FakeIsolate) {}

        evalClosure(_code: string, args: unknown[]): Promise<HtmlOutput> {
            const compiledJs = String(args[0])
            const pageUrl = String(args[1])
            let resolve: (output: HtmlOutput) => void = () => undefined
            let reject: (error: unknown) => void = () => undefined
            const promise = new Promise<HtmlOutput>(
                (resolvePromise, rejectPromise) => {
                    resolve = resolvePromise
                    reject = rejectPromise
                },
            )
            seams.evaluations.push({
                compiledJs,
                isolateId: this.isolate.id,
                resolve,
                reject,
            })
            const output: HtmlOutput = {
                kind: "html",
                html: `<p>${pageUrl}</p>`,
            }
            const slowEvaluation = /^slow-evaluation(?:-(\d+))?/.exec(
                compiledJs,
            )
            if (slowEvaluation)
                setTimeout(
                    () => resolve(output),
                    Number(slowEvaluation[1] ?? "150"),
                )
            else if (!compiledJs.startsWith("hold-evaluation")) resolve(output)
            return promise
        }

        release(): void {}
    }

    class FakeIsolate implements IsolateState {
        readonly id: number
        isDisposed = false
        disposeCalls = 0

        constructor() {
            this.id = seams.isolates.length + 1
            seams.isolates.push(this)
        }

        compileScript(): Promise<FakeScript> {
            return Promise.resolve(new FakeScript())
        }

        createContext(): Promise<FakeContext> {
            return Promise.resolve(new FakeContext(this))
        }

        dispose(): void {
            this.disposeCalls += 1
            this.isDisposed = true
        }
    }

    return { default: { Isolate: FakeIsolate } }
})

beforeAll(() => {
    configureSandboxPrewarmForTests({ idleMs: null })
})

afterAll(async () => {
    configureSandboxPrewarmForTests({ idleMs: null })
    await shutdownSandboxRender()
})

const request = new Request("http://sandbox.test/guide")

function input(
    marker: string,
    cacheKey: string,
): Parameters<typeof renderMdxInSandbox>[0] {
    return {
        compiledJs: marker,
        pageUrl: `/${cacheKey}`,
        cacheKey: `v-queue:${cacheKey}`,
        variations: null,
        request,
    }
}

async function waitForEvaluation(marker: string): Promise<EvaluationState> {
    await vi.waitFor(() => {
        expect(
            seams.evaluations.some(
                (evaluation) => evaluation.compiledJs === marker,
            ),
        ).toBe(true)
    })
    const evaluation = seams.evaluations.find(
        (entry) => entry.compiledJs === marker,
    )
    if (!evaluation) throw new Error("expected evaluation")
    return evaluation
}

test("shutdown disposes a runtime created by an already queued render", async () => {
    const before = seams.isolates.length
    const render = renderMdxInSandbox(
        input("ordinary shutdown-race", "shutdown-race"),
    )
    await shutdownSandboxRender()
    const result = await render

    expect(result).toMatchObject({ ok: true })
    const created = seams.isolates.slice(before)
    expect(created.length).toBeGreaterThan(0)
    expect(created.every((isolate) => isolate.isDisposed)).toBe(true)
})

test("an evaluation settling inside the host deadline grace completes", async () => {
    expect(SANDBOX_RENDER_HOST_DEADLINE_MS).toBe(
        SANDBOX_RENDER_TIMEOUT_MS + 250,
    )
    const settlementMs = SANDBOX_RENDER_TIMEOUT_MS + 100
    expect(settlementMs).toBeLessThan(SANDBOX_RENDER_HOST_DEADLINE_MS)
    const marker = `slow-evaluation-${settlementMs} grace-window`
    const result = await renderMdxInSandbox(input(marker, "grace-window"))

    expect(result).toMatchObject({ ok: true })
    if (result.ok) expect(result.html).toContain("/grace-window")
    const evaluation = await waitForEvaluation(marker)
    const isolate = seams.isolates[evaluation.isolateId - 1]
    expect(isolate).toMatchObject({ disposeCalls: 0, isDisposed: false })
})

test("an evaluation that does not settle times out and releases a queued slow render", async () => {
    const stalledMarker = "hold-evaluation queue-release"
    const queuedMarker = "slow-evaluation queue-release"
    const stalled = renderMdxInSandbox(input(stalledMarker, "queue-stalled"))
    const stalledEvaluation = await waitForEvaluation(stalledMarker)
    const queued = renderMdxInSandbox(input(queuedMarker, "queue-followup"))

    const [stalledResult, queuedResult] = await Promise.all([stalled, queued])
    expect(stalledResult).toMatchObject({ ok: false, reason: "timeout" })
    expect(queuedResult).toMatchObject({ ok: true })
    if (queuedResult.ok) expect(queuedResult.html).toContain("/queue-followup")

    const queuedEvaluation = await waitForEvaluation(queuedMarker)
    expect(queuedEvaluation.isolateId).toBeGreaterThan(
        stalledEvaluation.isolateId,
    )
    const stalledIsolate = seams.isolates[stalledEvaluation.isolateId - 1]
    expect(stalledIsolate).toMatchObject({ disposeCalls: 1, isDisposed: true })
})

test("repeated unsettled evaluations each recover", async () => {
    const markers = [
        "hold-evaluation repeated-1",
        "hold-evaluation repeated-2",
        "hold-evaluation repeated-3",
        "ordinary repeated-followup",
    ]
    const results = await Promise.all(
        markers.map((marker, index) =>
            renderMdxInSandbox(input(marker, `repeated-${index}`)),
        ),
    )

    for (const result of results.slice(0, 3))
        expect(result).toMatchObject({ ok: false, reason: "timeout" })
    expect(results[3]).toMatchObject({ ok: true })

    const isolateIds = []
    for (const marker of markers)
        isolateIds.push((await waitForEvaluation(marker)).isolateId)
    for (let index = 1; index < isolateIds.length; index++)
        expect(isolateIds[index]).toBeGreaterThan(isolateIds[index - 1] ?? 0)
})

test("late settlement stays with the render that produced it", async () => {
    const resultMarker = "hold-evaluation late-result"
    const resultFollowupMarker = "ordinary late-result-followup"
    const resultRender = renderMdxInSandbox(input(resultMarker, "late-result"))
    const resultEvaluation = await waitForEvaluation(resultMarker)
    const resultFollowup = renderMdxInSandbox(
        input(resultFollowupMarker, "late-result-followup"),
    )
    await waitForEvaluation(resultFollowupMarker)
    resultEvaluation.resolve({
        kind: "html",
        html: "<p>late result must not appear</p>",
    })
    const [result, followup] = await Promise.all([resultRender, resultFollowup])
    expect(result).toMatchObject({ ok: false, reason: "timeout" })
    expect(followup).toMatchObject({ ok: true })
    if (followup.ok) {
        expect(followup.html).toContain("/late-result-followup")
        expect(followup.html).not.toContain("late result must not appear")
    }

    const rejectionMarker = "hold-evaluation late-rejection"
    const rejectionFollowupMarker = "ordinary late-rejection-followup"
    const rejectionRender = renderMdxInSandbox(
        input(rejectionMarker, "late-rejection"),
    )
    const rejectionEvaluation = await waitForEvaluation(rejectionMarker)
    const rejectionFollowup = renderMdxInSandbox(
        input(rejectionFollowupMarker, "late-rejection-followup"),
    )
    await waitForEvaluation(rejectionFollowupMarker)
    rejectionEvaluation.reject(new Error("late rejection"))
    const [rejection, rejectionFollowupResult] = await Promise.all([
        rejectionRender,
        rejectionFollowup,
    ])
    expect(rejection).toMatchObject({ ok: false, reason: "timeout" })
    expect(rejectionFollowupResult).toMatchObject({ ok: true })
    if (rejectionFollowupResult.ok)
        expect(rejectionFollowupResult.html).toContain(
            "/late-rejection-followup",
        )
})
