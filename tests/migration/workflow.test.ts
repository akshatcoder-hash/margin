import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"

describe("Documentation migration workflow assets", () => {
    it("documents explicit write scopes and never runs a merge command", async () => {
        const workflow = await readFile(
            "examples/workflows/mintlify-migration.yml",
            "utf8",
        )
        expect(workflow).toContain("contents: write")
        expect(workflow).toContain("pull-requests: write")
        expect(workflow).toContain("issues: write")
        expect(workflow).not.toMatch(/gh pr merge|merge --auto/i)
        expect(workflow).toContain("collaborators/")
        expect(workflow).toContain("/permission")
        expect(workflow).toContain("admin|maintain|write")
    })

    it("keeps the action as orchestration around the bot entrypoint", async () => {
        const action = await readFile(
            "actions/mintlify-migration/action.yml",
            "utf8",
        )
        expect(action).toContain("scripts/migration-bot.ts")
        expect(action).toContain(
            "bun install --frozen-lockfile --linker isolated",
        )
        expect(action).not.toContain("migrate:mintlify")
        expect(action).toContain("GITHUB_ACTION_PATH")
        expect(action).not.toContain("margin-ref")
        expect(action).not.toContain("margin-repository")
        expect(action).not.toContain("git clone")
    })
})
