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
import {
    docusaurusMigrationReportSchema,
    migrateDocusaurus,
} from "../src/migrate/docusaurus"

const root = resolve(import.meta.dirname, "..")
const scratch = mkdtempSync(join(tmpdir(), "margin-docusaurus-test-"))

afterAll(() => {
    rmSync(scratch, { recursive: true, force: true })
})

function writeSource(name: string, files: Record<string, string>): string {
    const dir = join(scratch, name)
    for (const [path, content] of Object.entries(files)) {
        const destination = join(dir, path)
        mkdirSync(dirname(destination), { recursive: true })
        writeFileSync(destination, content, "utf8")
    }
    return dir
}

function sampleSource(name: string): string {
    return writeSource(name, {
        "docusaurus.config.js": `module.exports = {
  title: 'Sample Docs',
  tagline: 'Docs probe',
  url: 'https://docs.example.com',
  baseUrl: '/',
  favicon: 'img/favicon.ico',
  trailingSlash: true,
  themeConfig: {
    navbar: { items: [{ label: 'Guide', to: '/docs/guide/start' }] },
    colorMode: { defaultMode: 'dark' },
  },
  presets: [
    ['classic', { docs: { routeBasePath: 'docs', sidebarPath: './sidebars.js' } }],
  ],
}
`,
        "sidebars.js": `module.exports = {
  tutorialSidebar: [
    'index',
    { type: 'category', label: 'Guide', link: { type: 'doc', id: 'guide/index' }, collapsed: false, items: ['guide/start'] },
  ],
}
`,
        "docs/index.mdx":
            "---\ntitle: Home\nslug: /\n---\n\n# Home\n\n[Start](./guide/start.mdx)\n",
        "docs/guide/index.md":
            "---\ntitle: Guide\nsidebar_position: 1\nsidebar_label: Overview\n---\n\n# Guide\n",
        "docs/guide/start.mdx": `---
title: Start
image: /img/card.png
---

:::warning
Careful.
:::

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';
import Shared from '../partials/_shared.md';

<Tabs>
<TabItem value="one" label="One">

<Tip>

Green.

</Tip>

</TabItem>
</Tabs>

![Logo](/img/logo.png)
`,
        "docs/partials/_shared.md": "Shared content.\n",
        "static/img/logo.png": "png",
        "static/img/card.png": "card",
        "static/img/favicon.ico": "ico",
    })
}

async function runCli(args: string[]) {
    try {
        const { stdout, stderr } = await promisify(execFile)(
            "bun",
            ["scripts/migrate-docusaurus.ts", ...args],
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

describe("migrate:docusaurus", () => {
    it("converts config, content, navigation, and static assets into compiling Margin output", async () => {
        const source = sampleSource("sample-source")
        const out = join(scratch, "sample-out")

        const report = await migrateDocusaurus({ source, out })

        expect(report.status).toBe("passed")
        expect(report.violations).toEqual([])
        expect(report.pages.count).toBe(3)
        expect(existsSync(join(out, "docs.json"))).toBe(true)
        expect(existsSync(join(out, "img/logo.png"))).toBe(true)
        expect(existsSync(join(out, "snippets/shared.mdx"))).toBe(true)
        expect(existsSync(join(out, "partials/_shared.mdx"))).toBe(false)

        const docsJson = JSON.parse(
            readFileSync(join(out, "docs.json"), "utf8"),
        )
        expect(docsJson.name).toBe("Sample Docs")
        expect(docsJson.description).toBe("Docs probe")
        expect(docsJson.favicon).toBe("/img/favicon.ico")
        expect(docsJson.navbar.links).toEqual([
            { label: "Guide", href: "/guide/start" },
        ])
        expect(docsJson.navigation).toEqual({
            pages: [
                "index",
                {
                    group: "Guide",
                    root: "guide/index",
                    expanded: true,
                    pages: ["guide/start"],
                },
            ],
        })
        expect(docsJson.redirects).toEqual(
            expect.arrayContaining([
                {
                    source: "/docs/guide/start",
                    destination: "/guide/start",
                    permanent: true,
                },
            ]),
        )

        const page = readFileSync(join(out, "guide/start.mdx"), "utf8")
        expect(page).toContain("<Warning>")
        expect(page).toContain('<Tab value="one" title="One">')
        expect(page).toContain("![Logo](/img/logo.png)")
        expect(page).not.toContain("@theme/TabItem")
        expect(page).toContain("ogImage: /img/card.png")

        const home = readFileSync(join(out, "index.mdx"), "utf8")
        expect(home).toContain("[Start](/guide/start)")
    }, 60_000)

    it("uses a custom Docusaurus routeBasePath for links and redirects", async () => {
        const source = sampleSource("custom-route-source")
        const configPath = join(source, "docusaurus.config.js")
        writeFileSync(
            configPath,
            readFileSync(configPath, "utf8")
                .replace(
                    "docs: { routeBasePath: 'docs'",
                    "docs: { routeBasePath: 'reference'",
                )
                .replace("/docs/guide/start", "/reference/guide/start"),
            "utf8",
        )
        const out = join(scratch, "custom-route-out")

        const report = await migrateDocusaurus({ source, out })

        expect(report.status).toBe("passed")
        const docsJson = JSON.parse(
            readFileSync(join(out, "docs.json"), "utf8"),
        )
        expect(docsJson.navbar.links).toEqual([
            { label: "Guide", href: "/guide/start" },
        ])
        expect(docsJson.redirects).toEqual(
            expect.arrayContaining([
                {
                    source: "/reference/guide/start",
                    destination: "/guide/start",
                    permanent: true,
                },
            ]),
        )
        expect(docsJson.redirects).not.toEqual(
            expect.arrayContaining([
                expect.objectContaining({ source: "/docs/guide/start" }),
            ]),
        )
    }, 60_000)

    it("CLI writes a versioned machine-readable report", async () => {
        const source = sampleSource("cli-source")
        const out = join(scratch, "cli-out")
        const reportPath = join(scratch, "cli-report.json")
        const result = await runCli([
            "--source",
            source,
            "--out",
            out,
            "--json",
            reportPath,
        ])

        expect(result).toMatchObject({ code: 0 })
        expect(result.output).toContain("[migrate] passed:")
        const report = docusaurusMigrationReportSchema.parse(
            JSON.parse(readFileSync(reportPath, "utf8")),
        )
        expect(report.platform).toBe("docusaurus")
        expect(report.status).toBe("passed")
    }, 60_000)

    it("fails closed before writing unsafe output", async () => {
        const source = writeSource("unsafe-docusaurus-source", {
            "docusaurus.config.js": "module.exports = { title: 'Bad' }\n",
            "docs/index.mdx": "# Bad\n\n<script>alert(1)</script>\n",
        })
        const out = join(scratch, "unsafe-docusaurus-out")

        const report = await migrateDocusaurus({ source, out })

        expect(report.status).toBe("failed")
        expect(report.violations).toEqual([
            expect.objectContaining({ path: "index.mdx" }),
        ])
        expect(existsSync(out)).toBe(false)
    }, 60_000)
})
