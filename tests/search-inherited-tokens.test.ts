import {
    type AdvancedIndex,
    createSearchAPI,
} from "fumadocs-core/search/server"
import { describe, expect, test } from "vitest"
import { createMarginSearchServer } from "@/lib/search-server"

function pageWithToken(token: string, field: string): AdvancedIndex {
    const page: AdvancedIndex = {
        id: "/a",
        title: "A",
        description: "d",
        url: "/a",
        structuredData: {
            headings: [],
            contents: [
                {
                    heading: undefined,
                    content: "The bridge initializes.",
                },
            ],
        },
    }
    if (field === "content") {
        page.structuredData.contents[0] = {
            heading: undefined,
            content: `The ${token} initializes the bridge.`,
        }
    } else if (field === "title") {
        page.title = `A ${token} page`
    } else if (field === "heading") {
        page.structuredData.headings = [
            { id: "h", content: `The ${token} heading` },
        ]
    } else {
        throw new Error(`unknown field ${field}`)
    }
    return page
}

function hasPageHit(results: { type: string; url: string }[], url = "/a") {
    return results.some(
        (result) => result.type === "page" && result.url === url,
    )
}

async function searchWithMarginServer(indexes: AdvancedIndex[], query: string) {
    const server = await createMarginSearchServer({
        language: "english",
        indexes,
    })
    return server.search(query, { limit: 10 })
}

describe("search inherited object tokens", () => {
    test("builds and searches a page containing constructor", async () => {
        const server = await createMarginSearchServer({
            language: "english",
            indexes: [
                {
                    id: "/a",
                    title: "A",
                    description: "d",
                    url: "/a",
                    structuredData: {
                        headings: [],
                        contents: [
                            {
                                heading: undefined,
                                content:
                                    "The constructor initializes the bridge.",
                            },
                        ],
                    },
                },
            ],
        })

        expect(hasPageHit(await server.search("", { limit: 5 }))).toBe(true)

        const results = await server.search("constructor", { limit: 5 })
        expect(hasPageHit(results)).toBe(true)
        expect(
            results.some((result) =>
                result.content.includes(
                    "The constructor initializes the bridge.",
                ),
            ),
        ).toBe(true)

        const response = await server.GET(
            new Request("https://docs.test/api/search?query=constructor"),
        )
        expect(response.status).toBe(200)
        expect(hasPageHit(await response.json())).toBe(true)
    })

    test.each([
        ["constructor", "content"],
        ["constructor", "title"],
        ["constructor", "heading"],
        ["__proto__", "content"],
        ["__proto__", "title"],
        ["__proto__", "heading"],
    ])("%s in %s is searchable", async (token, field) => {
        const emptyResults = await searchWithMarginServer(
            [pageWithToken(token, field)],
            "",
        )
        expect(hasPageHit(emptyResults)).toBe(true)

        const results = await searchWithMarginServer(
            [pageWithToken(token, field)],
            token,
        )
        expect(hasPageHit(results)).toBe(true)
    })

    test("a prefix query that reaches constructor succeeds", async () => {
        const results = await searchWithMarginServer(
            [pageWithToken("constructor", "content")],
            "construct",
        )
        expect(hasPageHit(results)).toBe(true)
    })

    test("constructor still reaches longer forms", async () => {
        const page = pageWithToken("constructors", "content")
        page.id = "/plural"
        page.url = "/plural"
        const results = await searchWithMarginServer([page], "constructor")
        expect(hasPageHit(results, "/plural")).toBe(true)
    })

    test("exact constructor matches outrank longer forms", async () => {
        const plural = pageWithToken(
            "constructors constructors constructors",
            "content",
        )
        plural.id = "/plural"
        plural.url = "/plural"
        const exact = pageWithToken(
            "constructor constructor constructor",
            "content",
        )
        exact.id = "/exact"
        exact.url = "/exact"
        const results = await searchWithMarginServer(
            [plural, exact],
            "constructor",
        )
        expect(
            results
                .filter((result) => result.type === "page")
                .map((result) => result.url),
        ).toEqual(["/exact", "/plural"])
    })

    test.each([
        "toString",
        "valueOf",
        "hasOwnProperty",
        "isPrototypeOf",
        "toLocaleString",
        "propertyIsEnumerable",
        "prototype",
    ])("%s remains searchable", async (token) => {
        const results = await searchWithMarginServer(
            [pageWithToken(token, "content")],
            token,
        )
        expect(hasPageHit(results)).toBe(true)
    })

    test("ordinary results match the underlying search server", async () => {
        const indexes: AdvancedIndex[] = [
            {
                id: "/guide",
                title: "Guide",
                description: "Start here",
                url: "/guide",
                structuredData: {
                    headings: [{ id: "install", content: "Install" }],
                    contents: [
                        {
                            heading: "install",
                            content: "Run the installer and verify the output.",
                        },
                    ],
                },
            },
            {
                id: "/reference",
                title: "Reference",
                description: "API details",
                url: "/reference",
                structuredData: {
                    headings: [],
                    contents: [
                        {
                            heading: undefined,
                            content: "Configuration options and examples.",
                        },
                    ],
                },
            },
        ]
        const expectedServer = createSearchAPI("advanced", {
            language: "english",
            indexes,
        })
        const actualServer = await createMarginSearchServer({
            language: "english",
            indexes,
        })

        for (const query of ["", "install", "configuration", "missing"]) {
            const expected = await expectedServer.search(query, { limit: 10 })
            const actual = await actualServer.search(query, { limit: 10 })
            expect(actual).toEqual(expected)
        }
    })
})
