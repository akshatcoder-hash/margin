import { randomUUID } from "node:crypto"
import { waitUntil } from "@vercel/functions"
import { z } from "zod"
import { extensions } from "#docs-extensions"
import { db, schema } from "@/db"
import { enforceRateLimit } from "@/db/rate-limit"
import type { DocsSite } from "@/extensions/types"
import { captureException } from "@/instrument"
import {
    DOCS_AGENT_FEEDBACK_KINDS,
    DOCS_AGENT_FEEDBACK_SOURCES,
} from "@/types/constants"
import { classifyTraffic } from "@/types/traffic"
import { normalizeDocUrl } from "./agent-content"
import type { SiteSource } from "./source"

export const feedbackSchema = z
    .object({
        url: z
            .string()
            .min(1)
            .max(2048)
            .describe("The docs page URL or .md URL the feedback is about."),
        kind: z.enum(DOCS_AGENT_FEEDBACK_KINDS),
        message: z
            .string()
            .trim()
            .min(1)
            .max(2000)
            .describe(
                "What is wrong or missing. Required unless kind is helpful or not_helpful.",
            )
            .optional(),
        suggestedFix: z.string().max(2000).optional(),
        // Who is grading: the docs page thumbs widget, the Assistant's answer
        // thumbs, the docs MCP server, or (absent — every external caller) an
        // agent. Analytics splits human votes from agent reports on this; it is
        // self-reported, so it labels traffic rather than authenticating it.
        source: z
            .enum(DOCS_AGENT_FEEDBACK_SOURCES)
            .default("agent")
            .describe("Leave unset when an agent submits feedback."),
        // Chat-answer thumbs (components/ai/search.tsx) send back the id
        // /api/chat minted for the answer. Client-supplied and unauthenticated,
        // like `source`: it labels the row, it grants nothing.
        answerId: z
            .uuid()
            .describe("Id of the Assistant answer this feedback grades.")
            .optional(),
    })
    // helpful/not_helpful are thumbs votes and carry no message; every other
    // kind is a report that must say what is wrong, as the MCP tool requires.
    .refine(
        (f) =>
            f.kind === "helpful" ||
            f.kind === "not_helpful" ||
            f.message !== undefined,
        {
            path: ["message"],
            message:
                "Describe the problem: incorrect, missing, outdated, unclear and other reports need a message.",
        },
    )

// The pre-parse shape: the sink applies the `source` default itself.
export type FeedbackInput = z.input<typeof feedbackSchema>

/** A feedback POST is a few kilobytes of JSON; anything past this is refused
 * before it is parsed. */
export const MAX_FEEDBACK_BODY_BYTES = 16 * 1024

const DAY_MS = 24 * 60 * 60 * 1000

/** JSON Schema for GET ?schema discovery, derived from the same zod schema (no drift). */
export function feedbackJsonSchema() {
    return z.toJSONSchema(feedbackSchema, { io: "input" })
}

// Params are the DocsContext slice actually read, so the sink's tests
// (tests/agent-feedback-persist.test.ts) can build one without a resolved
// site source.
export function pageExists(
    ctx: { source: Pick<SiteSource, "getPage"> },
    url: string,
): boolean {
    return Boolean(ctx.source.getPage(normalizeDocUrl(url)))
}

/**
 * The feedback sink: a docs_agent_feedback row and a metadata log line.
 * Best-effort telemetry from a public endpoint: nothing here throws or
 * rejects. The row insert runs under `waitUntil` so the response never waits
 * on it; its failure is reported (captureException). The returned promise
 * settles with the insert.
 * The submitting agent is classified from the request's User-Agent
 * (Accept negotiation does not apply to a JSON POST or an MCP call).
 */
export function recordFeedback(
    ctx: {
        /** Site slug — the public id logs key on. */
        siteId: string
        site: DocsSite
        versionId: string | null
        source: Pick<SiteSource, "getPage">
    },
    request: Request,
    input: FeedbackInput,
): Promise<void> {
    const exists = pageExists(ctx, input.url)
    const traffic = classifyTraffic({
        userAgent: request.headers.get("user-agent") ?? "",
    })
    // Async IIFE: the db client resolves lazily and may throw synchronously
    // (no DATABASE_URL); that must land in the catch below, not the caller.
    const persisted = (async () => {
        // A host naming no site serves the placeholder (source.ts
        // emptySite), whose empty id no docs_site row carries.
        if (ctx.site.id === "") return
        // A public, unauthenticated write: rows are admitted up to a daily
        // ceiling per site (the shared Postgres limiter the Ask-AI chat
        // uses), and a submission over it is dropped. Feedback is
        // best-effort, so the caller still sees it accepted. The ceiling is
        // per site, not per caller, so one caller can fill a site's day.
        const admitted = await enforceRateLimit({
            bucket: "docs_feedback_site_day",
            key: `docs_feedback:${extensions.rateLimitScope?.(ctx.site) ?? ctx.site.id}`,
            limit: 2000,
            windowMs: DAY_MS,
        })
        if (!admitted.allowed) return
        await db.insert(schema.docsAgentFeedback).values({
            id: randomUUID(),
            siteId: ctx.site.id,
            versionId: ctx.versionId,
            pageUrl: input.url,
            pageExists: exists,
            kind: input.kind,
            source: input.source ?? "agent",
            message: input.message ?? null,
            suggestedFix: input.suggestedFix ?? null,
            answerId: input.answerId ?? null,
            agentName: traffic.id,
            agentKind: traffic.kind ?? traffic.category,
        })
    })().catch((error: unknown) => {
        captureException(error, { request })
    })
    waitUntil(persisted)
    // Metadata only — message/suggestedFix are agent-authored free text, the
    // same class of input the feedback route's PostHog event only ships when
    // agentConfig.observability.includeInputs is on. Platform logs shouldn't
    // be the unredacted exception, so they get lengths, not content.
    console.log(
        "[agent-feedback]",
        JSON.stringify({
            url: input.url,
            kind: input.kind,
            messageLength: input.message?.length ?? 0,
            suggestedFixLength: input.suggestedFix?.length ?? 0,
            site: ctx.siteId,
            pageExists: exists,
            answerId: input.answerId ?? null,
        }),
    )

    return persisted
}
