import { describe, expect, it, vi } from "vitest"
import {
    contentSignalValue,
    ROBOTS_AGENT_TOKENS,
    ROBOTS_DISALLOWABLE_AGENT_TOKENS,
    siteAgentSettings,
} from "@/lib/agent.config"
import { buildRobots } from "@/lib/agent-surface"
import { siteScope } from "@/lib/base-path"
import { CONFIG_EXTENSION_KEY, docsAgentsSchema } from "@/types/docs"

const resolveSiteVersion = vi.fn()
vi.mock("@/lib/source", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/source")>()),
    resolveSiteVersion: (...args: unknown[]) => resolveSiteVersion(...args),
}))

const { Route } = await import("@/routes/robots[.]txt")
const parseModule = await import("@/ingest/config")

const signal = contentSignalValue({
    search: true,
    aiInput: true,
    aiTrain: false,
})

function groups(body: string): Map<string, string[]> {
    const result = new Map<string, string[]>()
    for (const block of body.trim().split(/\n\n/)) {
        const lines = block.split("\n")
        const first = lines[0] ?? ""
        if (!first.startsWith("User-agent: ")) continue
        result.set(first.slice("User-agent: ".length), lines)
    }
    return result
}

describe("robots.txt AI crawler policy", () => {
    it("defaults every group to today's exact Allow output", () => {
        const body = buildRobots("https://docs.example.com", signal)
        const expectedLines = ROBOTS_AGENT_TOKENS.length + 1
        expect(body.match(/^User-agent: /gm)).toHaveLength(expectedLines)
        expect(body.match(/^Content-Signal: /gm)).toHaveLength(expectedLines)
        expect(body.match(/^Allow: \/$/gm)).toHaveLength(expectedLines)
        expect(body).not.toContain("Disallow:")
        expect(body).toBe(`User-agent: *
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

User-agent: GPTBot
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

User-agent: ChatGPT-User
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

User-agent: OAI-SearchBot
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

User-agent: ClaudeBot
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

User-agent: Claude-User
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

User-agent: PerplexityBot
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

User-agent: Google-Extended
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

User-agent: Applebot-Extended
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

User-agent: CCBot
Content-Signal: search=yes, ai-input=yes, ai-train=no
Allow: /

Sitemap: https://docs.example.com/sitemap.xml
`)
    })

    it("disallows configured crawler groups at the site's base path", () => {
        const blocked = [
            "GPTBot",
            "ClaudeBot",
            "CCBot",
            "Google-Extended",
            "PerplexityBot",
            "OAI-SearchBot",
        ]
        const body = buildRobots("https://example.com/docs", signal, blocked)
        const parsed = groups(body)

        for (const agent of blocked) {
            expect(parsed.get(agent)).toContain("Disallow: /docs")
            expect(parsed.get(agent)).toContain(`Content-Signal: ${signal}`)
            expect(parsed.get(agent)).not.toContain("Allow: /docs")
        }
    })

    it("leaves user-triggered fetchers, other agent groups, and the wildcard allowed", () => {
        const body = buildRobots(
            "https://example.com/docs",
            signal,
            ROBOTS_DISALLOWABLE_AGENT_TOKENS,
        )
        const parsed = groups(body)

        for (const agent of ROBOTS_DISALLOWABLE_AGENT_TOKENS) {
            expect(parsed.get(agent)).toContain("Disallow: /docs")
            expect(parsed.get(agent)).toContain(`Content-Signal: ${signal}`)
        }
        for (const agent of ["*", "ChatGPT-User", "Claude-User"]) {
            expect(parsed.get(agent)).toContain("Allow: /docs")
            expect(parsed.get(agent)).not.toContain("Disallow: /docs")
        }
        expect(body).not.toContain("User-agent: Perplexity-User")
        expect(parsed.get("*")).toContain("Allow: /docs")
    })

    it("reads the opt-in list from x-margin agents and defaults it empty", () => {
        expect(siteAgentSettings(null).robots.disallow).toEqual([])
        expect(
            siteAgentSettings({
                [CONFIG_EXTENSION_KEY]: {
                    agents: { robots: { disallow: ["GPTBot"] } },
                },
            }).robots.disallow,
        ).toEqual(["GPTBot"])
    })

    it("serves the configured policy from the robots.txt route", async () => {
        resolveSiteVersion.mockResolvedValue({
            config: {
                [CONFIG_EXTENSION_KEY]: {
                    agents: {
                        contentSignals: {
                            search: true,
                            aiInput: true,
                            aiTrain: false,
                        },
                        robots: { disallow: ["GPTBot"] },
                    },
                },
            },
        })
        const handlers = Route.options.server?.handlers
        if (!handlers || typeof handlers === "function")
            throw new Error("/robots.txt declares no handler map")
        const get = handlers.GET
        if (typeof get !== "function")
            throw new Error("/robots.txt declares no GET handler")

        const response = await siteScope().run(
            { basePath: "/docs", publicOrigin: null },
            () =>
                get({
                    request: new Request(
                        "https://example.com/docs/robots.txt",
                        {
                            headers: { host: "example.com" },
                        },
                    ),
                    params: {},
                    pathname: "/robots.txt",
                    context: undefined,
                    next: () => {
                        throw new Error("/robots.txt must answer itself")
                    },
                }),
        )
        if (!(response instanceof Response))
            throw new Error("/robots.txt did not answer with a Response")
        const parsed = groups(await response.text())

        expect(parsed.get("GPTBot")).toContain("Disallow: /docs")
        expect(parsed.get("GPTBot")).toContain(`Content-Signal: ${signal}`)
        expect(parsed.get("ClaudeBot")).toContain("Allow: /docs")
        expect(parsed.get("ChatGPT-User")).toContain("Allow: /docs")
        expect(parsed.get("*")).toContain("Allow: /docs")
    })

    it("accepts only collection crawler tokens, not user-triggered fetchers", () => {
        expect(
            docsAgentsSchema.safeParse({
                robots: { disallow: ["GPTBot", "ClaudeBot"] },
            }).success,
        ).toBe(true)
        for (const agent of [
            "ChatGPT-User",
            "Claude-User",
            "Perplexity-User",
        ]) {
            expect(
                docsAgentsSchema.safeParse({
                    robots: { disallow: [agent] },
                }).success,
            ).toBe(false)
        }
    })
})

describe("robots.disallow ingest recovery", () => {
    const parse = (disallow: unknown) => {
        const { parseDocsConfig } = parseModule
        const config = {
            name: "x",
            theme: "mint",
            colors: { primary: "#000000" },
            navigation: { pages: ["index"] },
            [CONFIG_EXTENSION_KEY]: {
                agents: {
                    contentSignals: { aiTrain: false },
                    robots: { disallow },
                },
            },
        }
        return parseDocsConfig([
            {
                kind: "text",
                path: "docs.json",
                content: JSON.stringify(config),
            },
        ])
    }

    it("keeps content signals when a token is unknown, and matches case", () => {
        const result = parse(["gptbot", "ChatGPT-User", " ClaudeBot "])
        const agents = result.config?.[CONFIG_EXTENSION_KEY]?.agents
        expect(agents?.contentSignals?.aiTrain).toBe(false)
        expect(agents?.robots?.disallow).toEqual(["GPTBot", "ClaudeBot"])
        expect(
            result.diagnostics.filter((d) => d.code === "field_invalid"),
        ).toHaveLength(1)
    })

    it("keeps content signals when disallow is not an array", () => {
        const result = parse("GPTBot")
        const agents = result.config?.[CONFIG_EXTENSION_KEY]?.agents
        expect(agents?.contentSignals?.aiTrain).toBe(false)
        expect(agents?.robots?.disallow).toEqual([])
    })
})
