import { createFileRoute } from "@tanstack/react-router"
import {
    type FormEvent,
    useCallback,
    useEffect,
    useMemo,
    useState,
} from "react"
import { buttonVariants } from "@/components/ui/button"
import { useBasePath, withBase } from "@/lib/base-path"
import { cn } from "@/lib/cn"
import {
    badgeSnippets,
    type MigrationPreview,
    workflowManualUrl,
} from "@/lib/migrate-one-click"

type PreviewState =
    | { status: "idle" }
    | { status: "loading" }
    | { status: "ready"; preview: MigrationPreview }
    | { status: "error"; message: string; connectUrl?: string }

type AuthState = {
    configured: boolean
    connected: boolean
    login: string | null
}

type DispatchState =
    | { status: "idle" }
    | { status: "loading" }
    | {
          status: "done"
          message: string
          actionsUrl?: string
          manualUrl?: string
      }
    | {
          status: "error"
          message: string
          setup?: string[]
          connectUrl?: string
          manualUrl?: string
      }

export const Route = createFileRoute("/migrate")({
    validateSearch: (search) => ({
        repo: typeof search.repo === "string" ? search.repo : undefined,
    }),
    head: () => ({
        meta: [
            { title: "Migrate to Margin in 1 click" },
            {
                name: "description",
                content:
                    "Preview a Mintlify or GitBook documentation migration and dispatch the repository's Margin migration workflow.",
            },
        ],
    }),
    component: MigratePage,
})

function MigratePage() {
    const initialRepo = Route.useSearch({ select: (search) => search.repo })
    const [repoInput, setRepoInput] = useState(initialRepo ?? "")
    const [previewState, setPreviewState] = useState<PreviewState>({
        status: "idle",
    })
    const [dispatchState, setDispatchState] = useState<DispatchState>({
        status: "idle",
    })
    const [origin, setOrigin] = useState("")
    const [copied, setCopied] = useState<string | null>(null)
    const [authState, setAuthState] = useState<AuthState | null>(null)
    const base = useBasePath()

    useEffect(() => {
        setOrigin(window.location.origin)
    }, [])

    const previewRepository = useCallback(
        async (value: string) => {
            setDispatchState({ status: "idle" })
            setPreviewState({ status: "loading" })
            try {
                const response = await fetch(
                    withBase(
                        `/api/migrate/preview?repo=${encodeURIComponent(value)}`,
                        base,
                    ),
                )
                const data = await response.json()
                if (!response.ok) {
                    setPreviewState({
                        status: "error",
                        message:
                            typeof data?.message === "string"
                                ? data.message
                                : "The repository preview could not be completed.",
                        connectUrl:
                            typeof data?.connectUrl === "string"
                                ? data.connectUrl
                                : undefined,
                    })
                    return
                }
                setPreviewState({ status: "ready", preview: data })
            } catch {
                setPreviewState({
                    status: "error",
                    message:
                        "The preview request did not reach the server. Check your connection and try again.",
                })
            }
        },
        [base],
    )

    useEffect(() => {
        if (initialRepo) void previewRepository(initialRepo)
    }, [initialRepo, previewRepository])

    useEffect(() => {
        let cancelled = false
        void fetch(withBase("/api/migrate/auth/status", base))
            .then(async (response) => {
                if (!response.ok) return
                const data = await response.json()
                if (cancelled) return
                setAuthState({
                    configured: data?.configured === true,
                    connected: data?.connected === true,
                    login: typeof data?.login === "string" ? data.login : null,
                })
            })
            .catch(() => undefined)
        return () => {
            cancelled = true
        }
    }, [base])

    function submitPreview(event: FormEvent<HTMLFormElement>) {
        event.preventDefault()
        void previewRepository(repoInput)
    }

    async function dispatchMigration() {
        if (previewState.status !== "ready") return
        setDispatchState({ status: "loading" })
        try {
            const response = await fetch(
                withBase("/api/migrate/dispatch", base),
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        repo: `${previewState.preview.repo.owner}/${previewState.preview.repo.repo}`,
                        sourcePath: "",
                        targetPath: "",
                        baseBranch: "",
                        ...(previewState.preview.source.platform
                            ? { platform: previewState.preview.source.platform }
                            : {}),
                    }),
                },
            )
            const data = await response.json()
            if (!response.ok) {
                setDispatchState({
                    status: "error",
                    message:
                        typeof data?.message === "string"
                            ? data.message
                            : "The migration workflow could not be dispatched yet.",
                    setup: Array.isArray(data?.setup) ? data.setup : undefined,
                    connectUrl:
                        typeof data?.connectUrl === "string"
                            ? data.connectUrl
                            : undefined,
                    manualUrl:
                        typeof data?.manualUrl === "string"
                            ? data.manualUrl
                            : undefined,
                })
                return
            }
            setDispatchState({
                status: "done",
                message:
                    typeof data?.message === "string"
                        ? data.message
                        : "Migration workflow dispatched.",
                actionsUrl:
                    typeof data?.actionsUrl === "string"
                        ? data.actionsUrl
                        : undefined,
                manualUrl:
                    typeof data?.manualUrl === "string"
                        ? data.manualUrl
                        : undefined,
            })
        } catch {
            setDispatchState({
                status: "error",
                message:
                    "The dispatch request did not reach the server. Check your connection and try again.",
            })
        }
    }

    const preview =
        previewState.status === "ready" ? previewState.preview : null
    const snippets = useMemo(() => {
        if (!preview || !origin) return null
        return badgeSnippets(`${origin}${base}`, {
            owner: preview.repo.owner,
            repo: preview.repo.repo,
        })
    }, [base, origin, preview])

    async function copySnippet(key: string, text: string) {
        const copiedToClipboard = await navigator.clipboard
            .writeText(text)
            .then(() => true)
            .catch(() => false)
        if (!copiedToClipboard) return
        setCopied(key)
        window.setTimeout(() => setCopied(null), 1600)
    }

    return (
        <main
            id="nd-page"
            tabIndex={-1}
            className="min-h-screen bg-fd-background text-fd-foreground"
            style={{ maxWidth: "none" }}
        >
            <header className="border-fd-border border-b">
                <div className="mx-auto flex max-w-6xl items-center justify-between px-5 py-4">
                    <a
                        href={withBase("/", base)}
                        className="font-semibold tracking-tight"
                    >
                        Margin
                    </a>
                    <a
                        href={withBase("/migrate-from-mintlify", base)}
                        className="text-fd-muted-foreground text-sm hover:text-fd-foreground"
                    >
                        Migration guide
                    </a>
                </div>
            </header>

            <section className="mx-auto grid max-w-6xl gap-10 px-5 py-12 md:grid-cols-[minmax(0,1.05fr)_minmax(320px,0.95fr)] md:py-20">
                <div>
                    <h1 className="max-w-2xl text-balance font-semibold text-4xl tracking-[-0.03em] md:text-6xl">
                        Move docs to Margin in one click.
                    </h1>
                    <p className="mt-5 max-w-2xl text-fd-muted-foreground text-lg leading-8">
                        Paste a GitHub repository. Margin inspects the docs
                        shape, previews the migration and agent-readability
                        audit, then hands off to the repository's own migration
                        workflow. Your source branch is never modified.
                    </p>

                    <form
                        onSubmit={submitPreview}
                        className="mt-8 flex max-w-2xl flex-col gap-3 sm:flex-row"
                    >
                        <label className="min-w-0 flex-1">
                            <span className="sr-only">GitHub repository</span>
                            <input
                                value={repoInput}
                                onChange={(event) => {
                                    setRepoInput(event.target.value)
                                    setPreviewState({ status: "idle" })
                                }}
                                placeholder="owner/repo or https://github.com/owner/repo"
                                className="w-full rounded-xl border border-fd-border bg-fd-card px-4 py-3 text-sm outline-none transition focus:border-fd-ring focus:ring-2 focus:ring-fd-ring/25"
                                autoComplete="off"
                                inputMode="url"
                            />
                        </label>
                        <button
                            type="submit"
                            disabled={previewState.status === "loading"}
                            className={cn(
                                buttonVariants({ variant: "primary" }),
                                "rounded-xl px-5 py-3",
                            )}
                        >
                            {previewState.status === "loading"
                                ? "Inspecting…"
                                : "Preview migration"}
                        </button>
                    </form>

                    {previewState.status === "error" ? (
                        <div
                            role="alert"
                            className="mt-5 max-w-2xl rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-red-700 text-sm dark:text-red-200"
                        >
                            {previewState.message}
                            {previewState.connectUrl ? (
                                <a
                                    href={withBase(
                                        previewState.connectUrl,
                                        base,
                                    )}
                                    className="mt-2 block font-medium underline underline-offset-2"
                                >
                                    Connect GitHub
                                </a>
                            ) : null}
                        </div>
                    ) : null}

                    <div className="mt-10 grid max-w-2xl gap-4 text-sm sm:grid-cols-3">
                        <div className="border-fd-border border-t pt-4">
                            <strong className="block font-medium">
                                Preview first
                            </strong>
                            <span className="mt-1 block text-fd-muted-foreground leading-6">
                                Static repository metadata only; the real CLI
                                validates conversion before the PR.
                            </span>
                        </div>
                        <div className="border-fd-border border-t pt-4">
                            <strong className="block font-medium">
                                Repo-owned run
                            </strong>
                            <span className="mt-1 block text-fd-muted-foreground leading-6">
                                The target repository runs its own GitHub
                                Actions workflow and owns the pull request.
                            </span>
                        </div>
                        <div className="border-fd-border border-t pt-4">
                            <strong className="block font-medium">
                                No source writes
                            </strong>
                            <span className="mt-1 block text-fd-muted-foreground leading-6">
                                Migration output lands on a separate branch for
                                review before anything merges.
                            </span>
                        </div>
                    </div>
                </div>

                <aside className="rounded-2xl border border-fd-border bg-fd-card p-5 shadow-[0_18px_60px_-28px_rgba(37,99,235,0.35)]">
                    {preview ? (
                        <PreviewPanel
                            preview={preview}
                            dispatchState={dispatchState}
                            authState={authState}
                            onDispatch={() => void dispatchMigration()}
                        />
                    ) : (
                        <EmptyPanel
                            loading={previewState.status === "loading"}
                        />
                    )}
                </aside>
            </section>

            {preview && snippets ? (
                <section className="mx-auto max-w-6xl px-5 pb-16">
                    <div className="grid gap-6 rounded-2xl bg-fd-secondary p-6 md:grid-cols-[0.85fr_1.15fr]">
                        <div>
                            <h2 className="font-semibold text-2xl tracking-tight">
                                Put the button where teams already look.
                            </h2>
                            <p className="mt-3 text-fd-muted-foreground text-sm leading-6">
                                Add the badge to a README, issue, or internal
                                migration tracker. It deep-links this flow with
                                the repository already filled in.
                            </p>
                            {/* biome-ignore lint/performance/noImgElement: the badge intentionally previews the exact embeddable SVG URL. */}
                            <img
                                src={snippets.imageUrl}
                                alt="Migrate to Margin badge"
                                className="mt-5 h-7"
                            />
                        </div>
                        <div className="grid gap-4">
                            <Snippet
                                label="Markdown"
                                text={snippets.markdown}
                                copied={copied === "markdown"}
                                onCopy={() =>
                                    void copySnippet(
                                        "markdown",
                                        snippets.markdown,
                                    )
                                }
                            />
                            <Snippet
                                label="HTML"
                                text={snippets.html}
                                copied={copied === "html"}
                                onCopy={() =>
                                    void copySnippet("html", snippets.html)
                                }
                            />
                        </div>
                    </div>
                </section>
            ) : null}
        </main>
    )
}

function EmptyPanel({ loading }: { loading: boolean }) {
    return (
        <div className="flex min-h-96 flex-col justify-center">
            <div className="rounded-xl border border-fd-border border-dashed p-5">
                <div className="font-medium text-sm">Migration preview</div>
                <div className="mt-2 text-fd-muted-foreground text-sm leading-6">
                    {loading
                        ? "Reading the repository tree and docs configuration…"
                        : "The audit score, detected docs root, migration steps, and workflow handoff appear here."}
                </div>
            </div>
            <div className="mt-4 grid gap-3 text-fd-muted-foreground text-sm">
                <div className="flex items-center gap-3">
                    <span className="h-px flex-1 bg-fd-border" />
                    contract
                    <span className="h-px flex-1 bg-fd-border" />
                </div>
                <code className="block overflow-x-auto rounded-lg bg-fd-muted p-3 font-mono text-xs">
                    bun run migrate:mintlify -- --source &lt;dir&gt; --out
                    &lt;dir&gt; --json &lt;report&gt;
                </code>
                <code className="block overflow-x-auto rounded-lg bg-fd-muted p-3 font-mono text-xs">
                    bun run migrate:gitbook -- --source &lt;dir&gt; --out
                    &lt;dir&gt; --json &lt;report&gt;
                </code>
                <code className="block overflow-x-auto rounded-lg bg-fd-muted p-3 font-mono text-xs">
                    margin audit [docs-dir] --format json
                </code>
            </div>
        </div>
    )
}

function PreviewPanel({
    preview,
    dispatchState,
    authState,
    onDispatch,
}: {
    preview: MigrationPreview
    dispatchState: DispatchState
    authState: AuthState | null
    onDispatch: () => void
}) {
    const base = useBasePath()
    const repoSlug = `${preview.repo.owner}/${preview.repo.repo}`
    const connectUrl = withBase(
        `/api/migrate/auth/login?repo=${encodeURIComponent(repoSlug)}`,
        base,
    )
    const scoreTone =
        preview.audit.score >= 80
            ? "text-emerald-600 dark:text-emerald-300"
            : preview.audit.score >= 55
              ? "text-amber-600 dark:text-amber-300"
              : "text-red-600 dark:text-red-300"
    return (
        <div>
            {preview.fixture ? (
                <div className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-800 text-xs dark:text-amber-200">
                    Interface fixture. This is not live repository data.
                </div>
            ) : null}
            <div className="flex items-start justify-between gap-4">
                <div>
                    <div className="text-fd-muted-foreground text-sm">
                        {preview.repo.owner}/{preview.repo.repo}
                    </div>
                    <div className="mt-1 font-semibold text-2xl tracking-tight">
                        {preview.source.path || "repository root"}
                    </div>
                    <div className="mt-1 text-fd-muted-foreground text-sm">
                        {preview.source.configFile ?? "no docs config detected"}
                    </div>
                </div>
                <div className="text-right">
                    <div className={cn("font-semibold text-4xl", scoreTone)}>
                        {preview.audit.score}
                    </div>
                    <div className="text-fd-muted-foreground text-xs">
                        agent context score
                    </div>
                </div>
            </div>

            <dl className="mt-6 grid grid-cols-3 gap-3 text-center">
                <div className="rounded-lg bg-fd-muted p-3">
                    <dt className="text-fd-muted-foreground text-xs">pages</dt>
                    <dd className="mt-1 font-semibold text-xl">
                        {preview.migration.files.pages}
                    </dd>
                </div>
                <div className="rounded-lg bg-fd-muted p-3">
                    <dt className="text-fd-muted-foreground text-xs">assets</dt>
                    <dd className="mt-1 font-semibold text-xl">
                        {preview.migration.files.assets}
                    </dd>
                </div>
                <div className="rounded-lg bg-fd-muted p-3">
                    <dt className="text-fd-muted-foreground text-xs">
                        approx. tokens
                    </dt>
                    <dd className="mt-1 font-semibold text-xl">
                        {preview.audit.estimatedTokens.toLocaleString()}
                    </dd>
                </div>
            </dl>
            <p className="mt-2 text-fd-muted-foreground text-xs leading-5">
                Token count is a byte-size approximation, not an exact tokenizer
                result; the audit CLI reports the full local analysis.
            </p>

            <div className="mt-6">
                <h2 className="font-medium text-sm">What the migration does</h2>
                <ol className="mt-3 grid gap-2 text-fd-muted-foreground text-sm">
                    {preview.migration.transformations.map((step) => (
                        <li key={step} className="flex gap-2">
                            <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-fd-primary" />
                            <span>{step}</span>
                        </li>
                    ))}
                </ol>
            </div>

            <div className="mt-6">
                <h2 className="font-medium text-sm">Audit findings</h2>
                <div className="mt-3 grid max-h-56 gap-2 overflow-y-auto pr-1">
                    {preview.audit.findings.map((finding) => (
                        <div
                            key={`${finding.code}:${finding.path ?? "global"}`}
                            className="rounded-lg border border-fd-border px-3 py-2 text-sm"
                        >
                            <span
                                className={cn(
                                    "mr-2 inline-block rounded-full px-2 py-0.5 font-medium text-xs",
                                    finding.severity === "error"
                                        ? "bg-red-500/10 text-red-700 dark:text-red-200"
                                        : finding.severity === "warning"
                                          ? "bg-amber-500/10 text-amber-700 dark:text-amber-200"
                                          : "bg-fd-muted text-fd-muted-foreground",
                                )}
                            >
                                {finding.severity}
                            </span>
                            {finding.message}
                            {finding.path ? (
                                <code className="mt-1 block font-mono text-fd-muted-foreground text-xs">
                                    {finding.path}
                                </code>
                            ) : null}
                        </div>
                    ))}
                </div>
            </div>

            <div className="mt-6 border-fd-border border-t pt-5">
                {authState?.configured && !authState.connected ? (
                    <a
                        href={connectUrl}
                        className={cn(
                            buttonVariants({ variant: "primary" }),
                            "block w-full rounded-xl px-4 py-3 text-center",
                        )}
                    >
                        Connect GitHub to create the PR
                    </a>
                ) : (
                    <button
                        type="button"
                        onClick={onDispatch}
                        disabled={dispatchState.status === "loading"}
                        className={cn(
                            buttonVariants({ variant: "primary" }),
                            "w-full rounded-xl px-4 py-3",
                        )}
                    >
                        {dispatchState.status === "loading"
                            ? "Dispatching workflow…"
                            : "Create migration PR"}
                    </button>
                )}
                <p className="mt-2 text-center text-fd-muted-foreground text-xs">
                    Uses empty workflow inputs by default so the target-repo
                    workflow auto-detects the docs root and output overlay.
                </p>

                {dispatchState.status === "done" ? (
                    <div className="mt-4 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-emerald-800 text-sm dark:text-emerald-200">
                        {dispatchState.message}
                        <div className="mt-2 flex gap-3">
                            {dispatchState.actionsUrl ? (
                                <a
                                    href={dispatchState.actionsUrl}
                                    className="underline underline-offset-2"
                                >
                                    Watch the run
                                </a>
                            ) : null}
                            {dispatchState.manualUrl ? (
                                <a
                                    href={dispatchState.manualUrl}
                                    className="underline underline-offset-2"
                                >
                                    Open workflow
                                </a>
                            ) : null}
                        </div>
                    </div>
                ) : null}

                {dispatchState.status === "error" ? (
                    <div className="mt-4 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-red-800 text-sm dark:text-red-200">
                        <div>{dispatchState.message}</div>
                        {dispatchState.setup ? (
                            <ol className="mt-3 list-decimal space-y-2 pl-5 text-xs leading-5">
                                {dispatchState.setup.map((step) => (
                                    <li key={step}>{step}</li>
                                ))}
                            </ol>
                        ) : null}
                        <div className="mt-3 flex gap-3 text-xs">
                            {dispatchState.connectUrl ? (
                                <a
                                    href={withBase(
                                        dispatchState.connectUrl,
                                        base,
                                    )}
                                    className="underline underline-offset-2"
                                >
                                    Connect GitHub
                                </a>
                            ) : null}
                            {dispatchState.manualUrl ? (
                                <a
                                    href={dispatchState.manualUrl}
                                    className="underline underline-offset-2"
                                >
                                    Run manually
                                </a>
                            ) : null}
                        </div>
                    </div>
                ) : null}

                {!preview.workflow.installed ? (
                    <div className="mt-4 rounded-xl bg-fd-muted p-3 text-fd-muted-foreground text-xs leading-5">
                        This repository does not yet contain{" "}
                        <code>.github/workflows/mintlify-migration.yml</code>.
                        Install the workflow first, or open{" "}
                        <a
                            href={workflowManualUrl({
                                owner: preview.repo.owner,
                                repo: preview.repo.repo,
                            })}
                            className="underline underline-offset-2"
                        >
                            the workflow page
                        </a>{" "}
                        after installation.
                    </div>
                ) : null}
            </div>
        </div>
    )
}

function Snippet({
    label,
    text,
    copied,
    onCopy,
}: {
    label: string
    text: string
    copied: boolean
    onCopy: () => void
}) {
    return (
        <div>
            <div className="mb-2 flex items-center justify-between gap-3">
                <span className="font-medium text-sm">{label}</span>
                <button
                    type="button"
                    onClick={onCopy}
                    className="rounded-md border border-fd-border px-2 py-1 text-xs hover:bg-fd-accent"
                >
                    {copied ? "Copied" : "Copy"}
                </button>
            </div>
            <code className="block overflow-x-auto rounded-lg border border-fd-border bg-fd-background p-3 font-mono text-xs leading-5">
                {text}
            </code>
        </div>
    )
}
