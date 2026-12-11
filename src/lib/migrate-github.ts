import { z } from "zod"

const githubApiBase = "https://api.github.com"
const userAgent = "margin-migrate-one-click"

export class GitHubApiError extends Error {
    readonly status: number

    constructor(status: number, message: string) {
        super(message)
        this.status = status
    }
}

export async function githubApi(input: {
    path: string
    token?: string
    method?: "GET" | "POST"
    body?: unknown
}): Promise<unknown> {
    const response = await fetch(`${githubApiBase}${input.path}`, {
        method: input.method ?? "GET",
        headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": userAgent,
            "X-GitHub-Api-Version": "2022-11-28",
            ...(input.token ? { Authorization: `Bearer ${input.token}` } : {}),
            ...(input.body !== undefined
                ? { "Content-Type": "application/json" }
                : {}),
        },
        body: input.body === undefined ? undefined : JSON.stringify(input.body),
    })
    const text = await response.text()
    let data: unknown = null
    try {
        data = text ? JSON.parse(text) : null
    } catch {
        data = null
    }
    if (!response.ok) {
        const message = z
            .object({ message: z.string().optional() })
            .safeParse(data)
        throw new GitHubApiError(
            response.status,
            message.success
                ? (message.data.message ?? `GitHub API ${response.status}`)
                : `GitHub API ${response.status}`,
        )
    }
    return data
}
