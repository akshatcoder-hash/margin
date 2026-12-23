import { describe, expect, it } from "vitest"
import { compileDocs } from "@/ingest/compile"

describe("mid-document frontmatter warning", () => {
    it("warns about stray frontmatter in the page body", async () => {
        const compiled = await compileDocs([
            {
                path: "docs.json",
                kind: "text",
                content: JSON.stringify({
                    name: "Frontmatter",
                    navigation: { pages: ["page"] },
                }),
            },
            {
                path: "page.mdx",
                kind: "text",
                content:
                    "---\ntitle: Page\n---\n\nBody.\n\n---\ntitle: Stray\n---\n",
            },
        ])
        if (!compiled.ok) throw new Error(JSON.stringify(compiled.violations))
        const suspects = compiled.diagnostics.filter(
            (diagnostic) => diagnostic.code === "content_suspect",
        )
        expect(suspects).toHaveLength(1)
        expect(suspects[0]?.path).toBe("page.mdx")
    })

    it("warns after an unclosed fence ends with its list item", async () => {
        const compiled = await compileDocs([
            {
                path: "docs.json",
                kind: "text",
                content: JSON.stringify({
                    name: "Frontmatter",
                    navigation: { pages: ["page"] },
                }),
            },
            {
                path: "page.mdx",
                kind: "text",
                content: [
                    "---",
                    "title: Page",
                    "---",
                    "",
                    "- Example",
                    "",
                    "  ```yaml",
                    "  example: value",
                    "",
                    "Outside.",
                    "",
                    "---",
                    "title: Stray",
                    "---",
                    "",
                ].join("\n"),
            },
        ])
        if (!compiled.ok) throw new Error(JSON.stringify(compiled.violations))
        const suspects = compiled.diagnostics.filter(
            (diagnostic) => diagnostic.code === "content_suspect",
        )
        expect(suspects).toHaveLength(1)
        expect(suspects[0]?.path).toBe("page.mdx")
    })

    it.each(["```", "~~~"])(
        "warns about stray frontmatter after a closed %s fence",
        async (fence) => {
            const compiled = await compileDocs([
                {
                    path: "docs.json",
                    kind: "text",
                    content: JSON.stringify({
                        name: "Frontmatter",
                        navigation: { pages: ["page"] },
                    }),
                },
                {
                    path: "page.mdx",
                    kind: "text",
                    content: [
                        "---",
                        "title: Page",
                        "---",
                        "",
                        `${fence}yaml`,
                        "---",
                        "title: Example",
                        "---",
                        fence,
                        "",
                        "---",
                        "title: Stray",
                        "---",
                        "",
                    ].join("\n"),
                },
            ])
            if (!compiled.ok)
                throw new Error(JSON.stringify(compiled.violations))
            const suspects = compiled.diagnostics.filter(
                (diagnostic) => diagnostic.code === "content_suspect",
            )
            expect(suspects).toHaveLength(1)
            expect(suspects[0]?.path).toBe("page.mdx")
        },
    )

    it.each([
        ["\n", false],
        ["\r\n", false],
        ["\n", true],
        ["\r\n", true],
    ] as const)(
        "ignores fenced frontmatter with newline %j and CodeGroup %s",
        async (newline, grouped) => {
            const compiled = await compileDocs([
                {
                    path: "docs.json",
                    kind: "text",
                    content: JSON.stringify({
                        name: "Frontmatter",
                        navigation: { pages: ["page"] },
                    }),
                },
                {
                    path: "page.mdx",
                    kind: "text",
                    content: [
                        "---",
                        "title: Page",
                        "---",
                        "",
                        grouped ? "<CodeGroup>" : "",
                        "```mdx",
                        "---",
                        "title: Example",
                        "---",
                        "```",
                        "",
                        "~~~yaml",
                        "---",
                        "title: Example",
                        "---",
                        "~~~",
                        grouped ? "</CodeGroup>" : "",
                        "",
                    ].join(newline),
                },
            ])
            if (!compiled.ok)
                throw new Error(JSON.stringify(compiled.violations))
            const suspects = compiled.diagnostics.filter(
                (diagnostic) => diagnostic.code === "content_suspect",
            )
            expect(suspects).toEqual([])
        },
    )

    it("still warns about a real paste after a CodeGroup", async () => {
        const compiled = await compileDocs([
            {
                path: "docs.json",
                kind: "text",
                content: JSON.stringify({
                    name: "Frontmatter",
                    navigation: { pages: ["page"] },
                }),
            },
            {
                path: "page.mdx",
                kind: "text",
                content: [
                    "<CodeGroup>",
                    "```yaml",
                    "example: true",
                    "```",
                    "</CodeGroup>",
                    "",
                    "---",
                    "title: Stray",
                    "---",
                ].join("\n"),
            },
        ])
        if (!compiled.ok) throw new Error(JSON.stringify(compiled.violations))
        expect(
            compiled.diagnostics.filter((d) => d.code === "content_suspect"),
        ).toHaveLength(1)
    })
})
