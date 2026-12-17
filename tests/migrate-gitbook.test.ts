import { execFile } from "node:child_process"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { afterAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { inspectGitBookSource, migrateGitBook } from "../src/migrate/gitbook"
import { migrationReportSchema } from "../src/migrate/mintlify"

const root = resolve(import.meta.dirname, "..")
const scratch = mkdtempSync(join(tmpdir(), "margin-gitbook-test-"))

afterAll(() => {
    rmSync(scratch, { recursive: true, force: true })
})

function writeSource(
    name: string,
    files: Record<string, string | Buffer>,
): string {
    const dir = join(scratch, name)
    for (const [path, content] of Object.entries(files)) {
        const destination = join(dir, path)
        mkdirSync(dirname(destination), { recursive: true })
        writeFileSync(destination, content)
    }
    return dir
}

async function runCli(args: string[]) {
    try {
        const { stdout, stderr } = await promisify(execFile)(
            "bun",
            ["scripts/migrate-gitbook.ts", ...args],
            { cwd: root, env: { PATH: process.env.PATH ?? "" } },
        )
        return { code: 0, output: stdout + stderr }
    } catch (error) {
        const failed = z
            .object({
                code: z.number(),
                stdout: z.string(),
                stderr: z.string(),
            })
            .parse(error)
        return { code: failed.code, output: failed.stdout + failed.stderr }
    }
}

function fixtureFiles(): Record<string, string | Buffer> {
    return {
        ".gitbook.yaml": `root: ./docs
structure:
  readme: README.md
  summary: SUMMARY.md
redirects:
  old/start: guide.md
`,
        "docs/README.md": `---
description: Start here
---
# Fixture Home

Welcome to <code class="expression">space.vars.product</code>.
`,
        "docs/SUMMARY.md": `# Summary

* [Home](README.md)
## Usage
* [Guide](guide.md)
  * [Nested](section/nested.md)
`,
        "docs/guide.md": `Guide
=====

{% hint style="warning" %}
Be careful with <SYSTEM_VALUE>. Use \`<driver_version>\` inline.
{% endhint %}

{% tabs %}
{% tab title="npm" %}
\`\`\`sh
npm install
\`\`\`
{% endtab %}
{% tab title="bun" %}
\`\`\`sh
bun install
\`\`\`
{% endtab %}
{% endtabs %}

{% stepper %}
{% step %}
## Install
Run it.
{% endstep %}
{% step %}
## Verify
Done.
{% endstep %}
{% endstepper %}

{% include file="shared.md" %}

{% embed url="https://www.youtube.com/watch?v=abc123" caption="Demo" %}

![Asset](.gitbook/assets/pic.png)

[Nested](section/nested.md)
`,
        "docs/section/nested.md": `# Nested

{% content-ref url="../guide.md" %}
[guide](../guide.md)
{% endcontent-ref %}
`,
        "docs/docs.json": '{"legacy":true}\n',
        "docs/.gitbook/includes/shared.md": "Included **content**.\n",
        "docs/.gitbook/vars.yaml": "product: Margin\n",
        "docs/.gitbook/assets/pic.png": Buffer.from("png"),
    }
}

describe("inspectGitBookSource", () => {
    it("detects configured roots and case-insensitive structure files", async () => {
        const sourcePath = writeSource("inspect-configured", fixtureFiles())
        const source = await inspectGitBookSource(sourcePath)

        expect(source).not.toBeNull()
        expect(source?.configFile).toBe(".gitbook.yaml")
        expect(source?.contentRoot).toBe(join(sourcePath, "docs"))
        expect(source?.readmePath).toBe("README.md")
        expect(source?.summaryPath).toBe("SUMMARY.md")
        expect(source?.pageCount).toBeGreaterThanOrEqual(3)
    })

    it("detects a conventional SUMMARY.md tree without .gitbook.yaml", async () => {
        const sourcePath = writeSource("inspect-summary", {
            "README.md": "# Home\n",
            "SUMMARY.md": "* [Home](README.md)\n* [Guide](guide.md)\n",
            "guide.md": "# Guide\n",
        })
        const source = await inspectGitBookSource(sourcePath)

        expect(source?.configFile).toBe("SUMMARY.md")
        expect(source?.contentRoot).toBe(sourcePath)
        expect(source?.summaryPath).toBe("SUMMARY.md")
    })

    it("rejects ordinary markdown repositories", async () => {
        const sourcePath = writeSource("inspect-negative", {
            "README.md": "# Package readme\n",
            "guide.md": "# Guide\n",
        })
        await expect(inspectGitBookSource(sourcePath)).resolves.toBeNull()
    })
})

describe("migrateGitBook", () => {
    it("converts navigation, blocks, includes, links, redirects, and hidden assets", async () => {
        const sourcePath = writeSource("full-fixture", fixtureFiles())
        const out = join(scratch, "full-out")
        const reportPath = join(scratch, "full-report.json")
        const report = await migrateGitBook({
            source: sourcePath,
            out,
            reportPath,
        })

        expect(report.status).toBe("passed")
        expect(report.platform).toBe("gitbook")
        expect(report.pages.count).toBe(3)
        expect(report.violations).toEqual([])
        migrationReportSchema.parse(report)

        expect(existsSync(join(out, "index.mdx"))).toBe(true)
        expect(existsSync(join(out, "README.md"))).toBe(false)
        expect(existsSync(join(out, "SUMMARY.md"))).toBe(false)
        expect(readFileSync(join(out, "assets/pic.png"))).toEqual(
            Buffer.from("png"),
        )
        expect(existsSync(join(out, ".gitbook/assets/pic.png"))).toBe(false)
        const index = readFileSync(join(out, "index.mdx"), "utf8")
        expect(index).toContain("Welcome to Margin.")
        expect(index).toContain("title: Fixture Home")
        expect(index).not.toContain("# Fixture Home")

        const guide = readFileSync(join(out, "guide.mdx"), "utf8")
        expect(guide).toContain("title: Guide")
        expect(guide).not.toContain("Guide\n=====")
        expect(guide).toContain("<Warning>")
        expect(guide).toContain("&lt;SYSTEM_VALUE>")
        expect(guide).toContain("`<driver_version>`")
        expect(guide).toContain("<Tabs>")
        expect(guide).toContain('<Tab title="npm">')
        expect(guide).toContain("<Steps>")
        expect(guide).toContain('<Step title="Install">')
        expect(guide).toContain("Included **content**.")
        expect(guide).toContain(
            '<Card title="Demo" href="https://www.youtube.com/watch?v=abc123" />',
        )
        expect(guide).toContain("![Asset](/assets/pic.png)")
        expect(guide).toContain("[Nested](/section/nested)")

        const nested = readFileSync(join(out, "section/nested.mdx"), "utf8")
        expect(nested).toContain('<Card title="guide" href="/guide" />')

        const config = z
            .object({
                navigation: z.object({
                    pages: z.array(z.unknown()),
                    groups: z.array(z.unknown()),
                }),
                redirects: z.array(
                    z.object({
                        source: z.string(),
                        destination: z.string(),
                        permanent: z.boolean().optional(),
                    }),
                ),
            })
            .parse(JSON.parse(readFileSync(join(out, "docs.json"), "utf8")))
        expect(config.navigation.pages).toEqual(["index"])
        expect(
            JSON.parse(readFileSync(join(out, "docs.json"), "utf8")),
        ).not.toMatchObject({
            legacy: true,
        })
        expect(config.redirects).toEqual([
            {
                source: "/old/start",
                destination: "/guide",
                permanent: true,
            },
        ])
    })

    it("converts columns and update blocks to supported Margin components", async () => {
        const sourcePath = writeSource("modern-blocks", {
            "SUMMARY.md": "* [Home](index.md)\n",
            "index.md": `---
layout:
  width: wide
---
# Home

{% columns %}
{% column %}
Left
{% endcolumn %}
{% column %}
Right
{% endcolumn %}
{% endcolumns %}

{% updates %}
{% update date="2026-01-02" tags="added, fixed" %}
Changed.
{% endupdate %}
{% endupdates %}

<!---->

$$f(x) = x * e^{2 pi i \\xi x}$$

{% swagger method="get" path="/items/{id}" baseUrl="https://api.example.com" summary="Get item" %}
{% swagger-description %}
Returns one item.
{% endswagger-description %}
{% swagger-parameter in="path" name="id" type="string" required="true" %}
Item identifier.
{% endswagger-parameter %}
{% swagger-response status="200: OK" description="The item." %}
Response body.
{% endswagger-response %}
{% endswagger %}
`,
        })
        const out = join(scratch, "modern-out")
        const report = await migrateGitBook({ source: sourcePath, out })

        expect(report.status).toBe("passed")
        const page = readFileSync(join(out, "index.mdx"), "utf8")
        expect(page).toContain("mode: wide")
        expect(page).toContain('<Columns cols="2">')
        expect(page).toContain("<div>\n\nLeft\n\n</div>")
        expect(page).toContain(
            '<Update label="2026-01-02" tags={["added","fixed"]}>',
        )
        expect(page).not.toContain("<!---->")
        expect(page).toContain("e^\\{2 pi i \\xi x\\}")
        expect(page).toContain("### GET /items/{id}")
        expect(page).toContain("Base URL: `https://api.example.com`")
        expect(page).toContain("Get item\n")
        expect(page).toContain('<ParamField path="id" type="string" required>')
        expect(page).toContain('<ResponseField name="200" type="OK">')
    })

    it("fails validation for invalid MDX instead of writing output", async () => {
        const sourcePath = writeSource("broken-links", {
            "SUMMARY.md": "* [Home](index.md)\n",
            "index.md": "# Home\n\n<Info>\n",
        })
        const out = join(scratch, "broken-out")
        const report = await migrateGitBook({ source: sourcePath, out })

        expect(report.status).toBe("failed")
        expect(report.violations.length).toBeGreaterThan(0)
        expect(existsSync(out)).toBe(false)
    })
})

describe("migrate:gitbook CLI", () => {
    it("writes the machine-readable report and refuses a non-empty output directory", async () => {
        const sourcePath = writeSource("cli-fixture", {
            "SUMMARY.md": "* [Home](index.md)\n* [Spaced](<spaced page.md>)\n",
            "index.md": "# Home\n\nHello.\n",
            "spaced page.md": "# Spaced\n",
        })
        const out = join(scratch, "cli-out")
        const reportPath = join(scratch, "cli-report.json")
        const result = await runCli([
            "--source",
            sourcePath,
            "--out",
            out,
            "--json",
            reportPath,
        ])

        expect(result.code).toBe(0)
        expect(result.output).toContain("[migrate] passed:")
        const report = migrationReportSchema.parse(
            JSON.parse(readFileSync(reportPath, "utf8")),
        )
        expect(report.platform).toBe("gitbook")

        mkdirSync(out, { recursive: true })
        writeFileSync(join(out, "existing.txt"), "keep", "utf8")
        const refused = await runCli(["--source", sourcePath, "--out", out])
        expect(refused.code).toBe(1)
        expect(refused.output).toContain("not empty")
    })
})
