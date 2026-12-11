import { Buffer } from "node:buffer"
import crypto from "node:crypto"
import { z } from "zod"
import { env } from "@/env"
import type { GitHubRepoRef } from "@/lib/migrate-one-click"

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

export function readToken(): string | undefined {
    return env.MIGRATION_GITHUB_TOKEN ?? env.GITHUB_TOKEN
}

function base64urlJson(value: unknown): string {
    return Buffer.from(JSON.stringify(value)).toString("base64url")
}

export function gitHubAppJwt(): string | null {
    if (!env.MIGRATION_GITHUB_APP_ID || !env.MIGRATION_GITHUB_APP_PRIVATE_KEY)
        return null
    const now = Math.floor(Date.now() / 1000)
    const unsigned = `${base64urlJson({ alg: "RS256", typ: "JWT" })}.${base64urlJson(
        {
            iat: now - 60,
            exp: now + 9 * 60,
            iss: env.MIGRATION_GITHUB_APP_ID,
        },
    )}`
    const key = env.MIGRATION_GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n")
    const signature = crypto
        .createSign("RSA-SHA256")
        .update(unsigned)
        .sign(key, "base64url")
    return `${unsigned}.${signature}`
}

export async function installationToken(
    ref: GitHubRepoRef,
): Promise<
    | { token: string; installationId: number }
    | { error: "app_not_installed" | "app_not_configured" }
> {
    const jwt = gitHubAppJwt()
    if (!jwt) return { error: "app_not_configured" }
    const installationData = await githubApi({
        path: `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/installation`,
        token: jwt,
    })
    const installation = z
        .object({ id: z.number().int() })
        .safeParse(installationData)
    if (!installation.success) return { error: "app_not_installed" }
    const tokenData = await githubApi({
        path: `/app/installations/${installation.data.id}/access_tokens`,
        token: jwt,
        method: "POST",
        body: {
            permissions: { actions: "write", metadata: "read" },
        },
    })
    const token = z.object({ token: z.string().min(1) }).safeParse(tokenData)
    if (!token.success) throw new Error("GitHub App token response was invalid")
    return { token: token.data.token, installationId: installation.data.id }
}

export async function dispatchAuth(ref: GitHubRepoRef): Promise<
    | { token: string; mode: "github-app"; installationId: number }
    | { token: string; mode: "token" }
    | {
          error:
              | "missing_credentials"
              | "app_not_installed"
              | "app_not_configured"
      }
> {
    if (env.MIGRATION_GITHUB_APP_ID && env.MIGRATION_GITHUB_APP_PRIVATE_KEY) {
        try {
            const installed = await installationToken(ref)
            if ("error" in installed) return { error: installed.error }
            return {
                token: installed.token,
                mode: "github-app",
                installationId: installed.installationId,
            }
        } catch (error) {
            if (error instanceof GitHubApiError && error.status === 404)
                return { error: "app_not_installed" }
            throw error
        }
    }
    const token = env.MIGRATION_GITHUB_TOKEN
    if (token) return { token, mode: "token" }
    return { error: "missing_credentials" }
}

export function privateKeyConfigured(): boolean {
    return Boolean(
        env.MIGRATION_GITHUB_APP_ID && env.MIGRATION_GITHUB_APP_PRIVATE_KEY,
    )
}
