/**
 * Server-side rendering of compiled site MDX (kind="js" bodies) inside a V8
 * isolate with no host access.
 *
 * The isolate (isolated-vm) receives exactly one thing: the self-contained
 * render bundle built from src/sandbox/render.tsx. Nothing is set on its
 * global — no `process`, `require`, `fetch`, timers, or DOM — so site
 * expressions can compute markup and nothing else. Each render gets a fresh
 * context (site globals never outlive one page), a 250 ms wall-clock
 * budget, the isolate's 128 MB heap cap, and a 2 MB ceiling on the HTML that
 * may leave the isolate; a blown limit surfaces as a typed failure so
 * routes/$.tsx keeps today's client-only path instead of failing the page.
 * Content versions are immutable, so the outcome is memoized per (version,
 * page): rendered HTML and the deterministic failures (timeout, throw,
 * oversized, memory) alike — a page that threw once throws again, and
 * re-running it would only burn another 250 ms per request. A memory kill is
 * memoized too, because it is the most expensive failure to repeat: it
 * disposes the shared isolate, so the offending page is quarantined after
 * ONE kill instead of tearing the isolate down on every request. Only the
 * transient failure (native addon unavailable) is never memoized.
 *
 * Renders are serialized through the shared isolate (one at a time; a
 * render costs ~17 ms) and coalesced per cache key, so a heap exhaustion
 * that disposes the isolate fails only the page that caused it — never an
 * unrelated render mid-flight — and concurrent cold misses for the same page
 * evaluate once. The trade-off is throughput: N concurrent distinct pages
 * queue behind each other instead of racing in the same 128 MB heap, where a
 * kill would take all of them down and a per-render isolate (the only true
 * isolation) costs far more than the render itself.
 */

import { createHash } from "node:crypto"
import bundle from "virtual:sandbox-render-bundle"
import { toHtml } from "hast-util-to-html"
import type ivm from "isolated-vm"
import { LRUCache } from "lru-cache"
import type { RootContent as MdastContent, PhrasingContent, Root } from "mdast"
import rehypeSanitize from "rehype-sanitize"
import { remark } from "remark"
import remarkGfm from "remark-gfm"
import remarkMdx from "remark-mdx"
import remarkRehype from "remark-rehype"
import { visit } from "unist-util-visit"
import { z } from "zod"
import { evaluateStaticMdxExpression } from "../types/docs-hast"
import { withBase } from "./base-path"
import { emitEvent } from "./observability"
import { sanitizeRenderedHtml } from "./sandbox-sanitize"

export type SandboxRenderResult =
    | { ok: true; html: string }
    | {
          ok: false
          reason: "timeout" | "memory" | "throw" | "unavailable" | "oversized"
          message: string
      }

export const SANDBOX_RENDER_TIMEOUT_MS = 250
/** Wall-clock limit for evaluation plus the copy back to the host. The grace
 * leaves the isolate's own timeout as the normal execution-failure path. */
export const SANDBOX_RENDER_HOST_DEADLINE_MS = SANDBOX_RENDER_TIMEOUT_MS + 250
export const SANDBOX_MEMORY_LIMIT_MB = 128
/** Longest HTML string (UTF-16 code units, ~bytes for markup) that may be
 * copied out of the isolate; longer output fails as `oversized` inside it. */
export const SANDBOX_MAX_HTML_BYTES = 2 * 1024 * 1024
/** Host-memory budget of the memo across all entries (HTML plus failures), in UTF-8 bytes. */
export const SANDBOX_CACHE_MAX_BYTES = 64 * 1024 * 1024
const CACHE_ENTRIES = 500
/** A memoized failure is a few object slots and a short message. */
const FAILURE_ENTRY_BYTES = 64

const sandboxOutputSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("html"), html: z.string() }),
    z.object({ kind: z.literal("oversized"), length: z.number() }),
    z.object({ kind: z.literal("error") }),
])

let evaluations = 0
let runtime: Promise<{ isolate: ivm.Isolate; script: ivm.Script }> | undefined
/** Tail of the render queue: every isolate evaluation chains onto it so the
 * shared isolate runs one render at a time. */
let queue: Promise<unknown> = Promise.resolve()

/** Idle time before preparing one fresh context with the trusted render
 * bundle (see schedulePrewarmIfIdle). */
export const SANDBOX_PREWARM_IDLE_MS = 10

interface PreparedContext {
    isolate: ivm.Isolate
    context: ivm.Context
}

/** At most one prepared context, holding ONLY the trusted bundle evaluation
 * (never site MDX). Consumed once by the next render turn, then released. */
let prepared: PreparedContext | null = null
let prewarmTimer: ReturnType<typeof setTimeout> | undefined
let prewarmIdleMs: number | null = SANDBOX_PREWARM_IDLE_MS
/** Cold-miss renders currently active (including host sanitization). */
let renderPending = 0
let shuttingDown = false
const prewarmCounters = {
    canceled: 0,
    prepared: 0,
    consumed: 0,
    unused: 0,
}

function releaseContext(context: ivm.Context): void {
    try {
        context.release()
    } catch {}
}

function disposeIsolate(isolate: ivm.Isolate): void {
    try {
        if (!isolate.isDisposed) isolate.dispose()
    } catch {}
}

function isScriptTimeout(message: string): boolean {
    return /^Script execution timed out\.?$/i.test(message)
}

function cancelPrewarmTimer(): void {
    if (prewarmTimer === undefined) return
    clearTimeout(prewarmTimer)
    prewarmTimer = undefined
    prewarmCounters.canceled += 1
}

/** Release the prepared slot (if any) and count it as unused. */
function releasePrepared(): void {
    if (prepared === null) return
    releaseContext(prepared.context)
    prepared = null
    prewarmCounters.unused += 1
}

/** Take the prepared context for `isolate`, at most once. A stale context
 * (different or disposed isolate) is released and reported as unused. */
function takePreparedContext(isolate: ivm.Isolate): ivm.Context | null {
    const entry = prepared
    prepared = null
    if (entry === null) return null
    if (entry.isolate !== isolate || isolate.isDisposed) {
        releaseContext(entry.context)
        prewarmCounters.unused += 1
        return null
    }
    prewarmCounters.consumed += 1
    return entry.context
}

/** Create a fresh context and evaluate the trusted render bundle in it. The
 * bundle evaluation is the same trusted step every render performs; site MDX
 * never runs here. Releases the context if evaluation fails. */
async function prepareFreshContext(
    isolate: ivm.Isolate,
    script: ivm.Script,
): Promise<ivm.Context> {
    const context = await isolate.createContext()
    try {
        await script.run(context, { timeout: SANDBOX_RENDER_TIMEOUT_MS })
        return context
    } catch (error) {
        releaseContext(context)
        throw error
    }
}

function schedulePrewarmIfIdle(): void {
    if (shuttingDown || prewarmIdleMs === null || prewarmIdleMs < 0) return
    if (renderPending > 0 || prepared !== null || prewarmTimer !== undefined)
        return
    if (runtime === undefined) return
    prewarmTimer = setTimeout(() => {
        prewarmTimer = undefined
        runPrewarm()
    }, prewarmIdleMs)
    // An idle timer must never keep a process or test worker alive.
    prewarmTimer.unref()
}

/** Queue one prewarm turn behind any in-flight render. A render that arrived
 * while the timer was pending prepares inline instead of waiting on a prewarm
 * it no longer needs. Failures are swallowed — a failed prewarm never poisons
 * the queue or the memo. */
function runPrewarm(): void {
    const turn = queue.then(async () => {
        if (shuttingDown || renderPending > 0 || prepared !== null) return
        if (runtime === undefined) return
        let active: { isolate: ivm.Isolate; script: ivm.Script }
        try {
            active = await runtime
        } catch {
            return
        }
        if (shuttingDown || active.isolate.isDisposed) return
        let context: ivm.Context
        try {
            context = await prepareFreshContext(active.isolate, active.script)
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error)
            // A trusted-bundle timeout leaves the isolate wedged; dispose it
            // so the next render rebuilds inline (as a render timeout does).
            if (isScriptTimeout(message)) disposeIsolate(active.isolate)
            return
        }
        if (shuttingDown || active.isolate.isDisposed) {
            releaseContext(context)
            prewarmCounters.unused += 1
            return
        }
        prepared = { isolate: active.isolate, context }
        prewarmCounters.prepared += 1
    })
    queue = turn.then(
        () => undefined,
        () => undefined,
    )
}

/** Test seam: set the idle threshold (null/negative disables) and drop any
 * scheduled timer or prepared context. */
export function configureSandboxPrewarmForTests(input: {
    idleMs: number | null
}): void {
    prewarmIdleMs = input.idleMs
    cancelPrewarmTimer()
    releasePrepared()
}

/** Stop background prewarming and release a prepared context. Waits for any
 * in-flight queue turn to settle, then disposes the shared isolate. */
export async function shutdownSandboxRender(): Promise<void> {
    shuttingDown = true
    cancelPrewarmTimer()
    releasePrepared()
    await queue
    const active = runtime
    runtime = undefined
    if (active) {
        try {
            const { isolate } = await active
            disposeIsolate(isolate)
        } catch {}
    }
    shuttingDown = false
}

interface SandboxRenderInput {
    compiledJs: string
    pageUrl: string
    /** The site's base path: links and asset URLs in the snapshot carry
     * it, as they do after hydration. Omitted: the domain root. */
    basePath?: string
    /** Caller partition key (`${siteId}:${versionId}:${pageId}:${basePath}`);
     * renderMdxInSandbox binds the remaining output-shaping inputs before
     * memoizing. */
    cacheKey: string
    /** docs.json `variations.options` (per-version config, covered by
     * cacheKey): the isolate wraps the article in the same VariationsProvider
     * the route does, so a ViewGroup snapshot shows the configured default
     * view. JSON-serializable; copied into the isolate. */
    variations: readonly { id: string; label: string }[] | null
    /** Locale tag of the page (fixed by the page, so covered by cacheKey):
     * article components read chrome copy for it, as under the root route.
     * Omitted: English. */
    locale?: string
    /** Request the render serves — the ssr_sandbox_failed event rides it.
     * Coalesced callers share the first caller's event. */
    request: Request
}

async function renderColdMiss(
    input: SandboxRenderInput,
): Promise<SandboxRenderResult> {
    let result: SandboxRenderResult
    // Serialize through the shared isolate (see the module comment): the
    // turn settles either way, so a failed render never blocks the queue.
    let siteStage = false
    let renderTimedOut = false
    const turn = queue.then(async (): Promise<SandboxRenderResult> => {
        // Lazy: the native addon loads on first use, so a host without the
        // prebuilt binary degrades to the client-only path rather than
        // failing module init for every route.
        const { default: isolatedVm } = await import("isolated-vm")
        // One isolate per function instance; a memory-limit kill disposes
        // it, so rebuild (and recompile the bundle) when that happened. A
        // failed construction/compile clears the memo so the next request
        // retries instead of inheriting the rejection for the instance's life.
        if (runtime === undefined || (await runtime).isolate.isDisposed) {
            const building = (async () => {
                const isolate = new isolatedVm.Isolate({
                    memoryLimit: SANDBOX_MEMORY_LIMIT_MB,
                })
                const script = await isolate.compileScript(bundle, {
                    filename: "sandbox-render.js",
                })
                return { isolate, script }
            })()
            runtime = building
            building.catch(() => {
                if (runtime === building) runtime = undefined
            })
        }
        const { isolate, script } = await runtime
        // The context is released below and never returned to the slot, so a
        // context that executed site MDX is never reused.
        const context =
            takePreparedContext(isolate) ??
            (await prepareFreshContext(isolate, script))
        try {
            evaluations += 1
            // Everything above is our toolchain (addon, isolate,
            // bundle). From here the isolate runs site code, so a
            // thrown Error is the site's — classified by this stage
            // marker, never by attacker-controlled message text.
            siteStage = true
            // The host deadline covers evaluation and the copy back. Once
            // it expires the old isolate is discarded and its late
            // settlement is ignored.
            const output = sandboxOutputSchema.parse(
                await new Promise((resolve, reject) => {
                    let settled = false
                    const deadline = setTimeout(() => {
                        if (settled) return
                        settled = true
                        renderTimedOut = true
                        disposeIsolate(isolate)
                        reject(new Error("Script execution timed out."))
                    }, SANDBOX_RENDER_HOST_DEADLINE_MS)
                    const settle = (complete: () => void): void => {
                        if (settled) return
                        settled = true
                        clearTimeout(deadline)
                        complete()
                    }
                    try {
                        context
                            .evalClosure(
                                "return __renderMdx($0, $1, $2, $3, $4, $5)",
                                [
                                    input.compiledJs,
                                    input.pageUrl,
                                    SANDBOX_MAX_HTML_BYTES,
                                    input.variations,
                                    input.locale ?? null,
                                    input.basePath ?? "",
                                ],
                                {
                                    timeout: SANDBOX_RENDER_TIMEOUT_MS,
                                    arguments: { copy: true },
                                    result: { copy: true },
                                },
                            )
                            .then(
                                (value) => settle(() => resolve(value)),
                                (error) => settle(() => reject(error)),
                            )
                    } catch (error) {
                        settle(() => reject(error))
                    }
                }),
            )
            if (output.kind === "html") return { ok: true, html: output.html }
            if (output.kind === "oversized")
                return {
                    ok: false,
                    reason: "oversized",
                    message: `rendered ${output.length} chars; limit ${SANDBOX_MAX_HTML_BYTES}`,
                }
            return {
                ok: false,
                reason: "throw",
                message: "page render threw",
            }
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error)
            if (siteStage && isScriptTimeout(message)) {
                renderTimedOut = true
                disposeIsolate(isolate)
            }
            throw error
        } finally {
            releaseContext(context)
        }
    })
    queue = turn.then(
        () => undefined,
        () => undefined,
    )
    try {
        result = await turn
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const disposed =
            runtime !== undefined &&
            (await runtime.then(
                (active) => active.isolate.isDisposed,
                () => false,
            ))
        result = {
            ok: false,
            reason: !siteStage
                ? "unavailable"
                : renderTimedOut
                  ? "timeout"
                  : disposed
                    ? "memory"
                    : "throw",
            message: message.slice(0, 500),
        }
    }
    if (result.ok) {
        try {
            result = { ok: true, html: sanitizeRenderedHtml(result.html) }
        } catch (error) {
            result = {
                ok: false,
                reason: "throw",
                message:
                    `server-output sanitization failed: ${error instanceof Error ? error.message : String(error)}`.slice(
                        0,
                        500,
                    ),
            }
        }
    }
    if (!result.ok) {
        emitEvent(input.request, {
            type: "ssr_sandbox_failed",
            reason: result.reason,
            message: result.message,
            route: input.pageUrl,
        })
    }
    return result
}

/** LRU keyed `${versionId}:${pageId}`, bounded by both the entry count and
 * the byte budget. `fetchMethod` coalesces cold misses per key: a second
 * caller for the same key awaits the first render instead of evaluating
 * (and inserting) twice. */
const memo = new LRUCache<string, SandboxRenderResult, SandboxRenderInput>({
    max: CACHE_ENTRIES,
    maxSize: SANDBOX_CACHE_MAX_BYTES,
    // LRUCache sizes must be positive, and an empty render is still an entry.
    sizeCalculation: (result) =>
        result.ok
            ? Math.max(1, Buffer.byteLength(result.html, "utf8"))
            : FAILURE_ENTRY_BYTES + Buffer.byteLength(result.message, "utf8"),
    ignoreFetchAbort: true,
    fetchMethod: async (_key, _stale, { context: input }) => {
        // Any cold render cancels a pending idle timer; the prepared context
        // stays for this turn to consume.
        renderPending += 1
        cancelPrewarmTimer()
        try {
            return await renderColdMiss(input)
        } finally {
            renderPending -= 1
            if (renderPending === 0) schedulePrewarmIfIdle()
        }
    },
})

/** Test seam: how often the isolate actually evaluated a page, and the memo's
 * current footprint. */
export function sandboxRenderStats(): {
    evaluations: number
    cacheEntries: number
    cacheBytes: number
    prewarm: {
        ready: boolean
        canceled: number
        prepared: number
        consumed: number
        unused: number
    }
} {
    return {
        evaluations,
        cacheEntries: memo.size,
        cacheBytes: memo.calculatedSize,
        prewarm: {
            ready: prepared !== null,
            ...prewarmCounters,
        },
    }
}

export async function renderMdxInSandbox(
    input: SandboxRenderInput,
): Promise<SandboxRenderResult> {
    const boundKey = createHash("sha256")
        .update(
            JSON.stringify([
                input.cacheKey,
                input.compiledJs,
                input.pageUrl,
                input.basePath ?? "",
                input.variations ?? null,
                input.locale ?? "en",
            ]),
        )
        .digest("hex")
    const result = await memo.forceFetch(boundKey, { context: input })
    // The transient failure (native addon unavailable) is never memoized:
    // the next request retries.
    if (
        !result.ok &&
        result.reason === "unavailable" &&
        memo.peek(boundKey) === result
    )
        memo.delete(boundKey)
    return result
}

/** Host-memory budget of the declined-page fallback memo, in UTF-8 bytes. */
const FALLBACK_CACHE_MAX_BYTES = 16 * 1024 * 1024

interface DeclinedFallbackInput {
    /** `${versionId}:${pageId}:${basePath}`, as for renderMdxInSandbox. */
    cacheKey: string
    /** The site's base path, as for renderMdxInSandbox: root-relative link
     * and image URLs get it. */
    basePath: string
    /** Frontmatter description: ingest quotes it in the stored rendition,
     * and the page header already shows it. */
    description: string | null
    /** The page's stored agent rendition (docs_page.processed_markdown). */
    markdown: () => Promise<string>
}

/**
 * The article for a page the isolate declined (INV-2: a failure degrades to
 * readable server HTML, never to tenant code running on the host). The
 * stored rendition is rendered as DATA: parsed as MDX so component bodies
 * stay Markdown, then every component is unwrapped to its children (its
 * title/label or field name as a bold lead line), ESM and non-literal
 * expressions dropped, raw HTML dropped by remark-rehype, and the result
 * sanitized with GitHub's element/attribute/URL-scheme allow-list. A
 * rendition that is not valid MDX parses as plain Markdown, where component
 * tags are raw HTML: their text survives, the tags do not. Memoized per
 * immutable (version, page) like the isolate outcome itself, so a declined
 * page costs one DB read and one render per instance.
 */
const fallbackMemo = new LRUCache<string, string, DeclinedFallbackInput>({
    max: CACHE_ENTRIES,
    maxSize: FALLBACK_CACHE_MAX_BYTES,
    sizeCalculation: (html) => Math.max(1, Buffer.byteLength(html, "utf8")),
    ignoreFetchAbort: true,
    fetchMethod: async (_key, _stale, { context: input }) => {
        let markdown = await input.markdown()
        if (input.description) {
            // Ingest's quote leads the body, or follows an authored H1.
            const quote = `> ${input.description.trim().replace(/\s*\n\s*/g, " ")}\n`
            const h1 = /^# [^\n]*\n/.exec(markdown)?.[0] ?? ""
            if (markdown.startsWith(`${h1}${h1 ? "\n" : ""}${quote}`))
                markdown =
                    h1 +
                    markdown
                        .slice(h1.length + (h1 ? 1 : 0) + quote.length)
                        .replace(/^\n/, "")
        }
        let root: Root
        try {
            root = remark().use(remarkMdx).use(remarkGfm).parse(markdown)
        } catch {
            root = remark().use(remarkGfm).parse(markdown)
            visit(root, "html", (node, index, parent) => {
                if (!parent || index === undefined) return
                const text = node.value.replace(/<[^>]*>/g, " ").trim()
                parent.children.splice(index, 1, {
                    type: "text",
                    value: text,
                })
            })
        }
        visit(root, ["link", "image", "definition"], (node) => {
            if ("url" in node) node.url = withBase(node.url, input.basePath)
        })
        visit(root, (node, index, parent) => {
            if (!parent || index === undefined) return
            if (
                node.type === "mdxjsEsm" ||
                node.type === "mdxFlowExpression" ||
                node.type === "mdxTextExpression"
            ) {
                const [statement, ...rest] =
                    node.type === "mdxjsEsm"
                        ? []
                        : (node.data?.estree?.body ?? [])
                const literal =
                    statement?.type === "ExpressionStatement" &&
                    rest.length === 0
                        ? evaluateStaticMdxExpression(statement.expression)
                        : null
                const value =
                    literal?.ok &&
                    (typeof literal.value === "string" ||
                        typeof literal.value === "number")
                        ? String(literal.value)
                        : null
                if (value === null) parent.children.splice(index, 1)
                else
                    parent.children.splice(
                        index,
                        1,
                        node.type === "mdxFlowExpression"
                            ? {
                                  type: "paragraph",
                                  children: [{ type: "text", value }],
                              }
                            : { type: "text", value },
                    )
                return index
            }
            if (
                node.type !== "mdxJsxFlowElement" &&
                node.type !== "mdxJsxTextElement"
            )
                return
            const attribute = (name: string) => {
                const value = node.attributes.find(
                    (entry) =>
                        entry.type === "mdxJsxAttribute" && entry.name === name,
                )?.value
                return typeof value === "string" ? value : null
            }
            // ParamField's own name precedence (components/mdx.tsx).
            const field =
                attribute("path") ??
                attribute("query") ??
                attribute("body") ??
                attribute("header") ??
                attribute("name")
            const type = attribute("type")
            const label: PhrasingContent[] = field
                ? [
                      { type: "inlineCode", value: field },
                      ...(type
                          ? [
                                {
                                    type: "text",
                                    value: ` (${type})`,
                                } satisfies PhrasingContent,
                            ]
                          : []),
                  ]
                : [
                      {
                          type: "text",
                          value: attribute("title") ?? attribute("label") ?? "",
                      },
                  ]
            const lead: PhrasingContent[] =
                field || attribute("title") || attribute("label")
                    ? [{ type: "strong", children: label }]
                    : []
            const replacement: MdastContent[] =
                node.type === "mdxJsxFlowElement"
                    ? [
                          ...(lead.length > 0
                              ? [
                                    {
                                        type: "paragraph",
                                        children: lead,
                                    } satisfies MdastContent,
                                ]
                              : []),
                          ...node.children,
                      ]
                    : [
                          ...lead,
                          ...(lead.length > 0 && node.children.length > 0
                              ? [
                                    {
                                        type: "text",
                                        value: " ",
                                    } satisfies PhrasingContent,
                                ]
                              : []),
                          ...node.children,
                      ]
            parent.children.splice(index, 1, ...replacement)
            return index
        })
        const processor = remark()
            .use(remarkGfm)
            .use(remarkRehype)
            .use(rehypeSanitize)
        return `<div data-ssr-fallback="">${toHtml(await processor.run(root))}</div>`
    },
})

export function renderDeclinedFallback(
    input: DeclinedFallbackInput,
): Promise<string> {
    return fallbackMemo.forceFetch(input.cacheKey, { context: input })
}
