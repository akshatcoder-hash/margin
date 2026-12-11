# Automate Mintlify migration pull requests

Use Margin's migration workflow to produce a reviewable pull request for a Mintlify documentation repository. The workflow detects the docs root, invokes the external migration pipeline, applies converted output on a bot-owned branch, and generates repository-specific agent context. It does not implement conversion and does not auto-merge.

## Do this

1. Copy `examples/workflows/mintlify-migration.yml` to `.github/workflows/mintlify-migration.yml` in the target repository.
2. Pin `maniculehq/margin/actions/mintlify-migration@main` to a reviewed Margin commit containing the migration pipeline. The action runs the toolkit from the same pinned snapshot.
3. Run the workflow manually, or comment `/margin migrate` on an issue as a user with write, maintain, or admin repository permission.
4. Review warnings, changed files, and real ingest/build validation before merging the pull request.

Pipeline contract:

```sh
bun run migrate:mintlify -- --source <dir> --out <dir> --json <report>
```

## Facts

- The action implementation is `actions/mintlify-migration/action.yml`.
- `source-path` selects the docs root containing `docs.json` or `mint.json`; empty auto-detects the repository root or exactly one first-level docs directory.
- `target-path` defaults to the detected docs root and receives the converted overlay.
- `base-branch` defaults to the repository default branch.
- `branch` defaults to `margin/mintlify-migration` and must use the `margin/` prefix.
- `generate-agent-context` defaults to `true`.
- `create-pr` defaults to `true`.
- The migration pipeline is local-only and never mutates `--source`.
- The bot requires a clean target checkout.
- The overlay overwrites only paths emitted by the converter and does not delete files absent from converter output.
- Output paths ignored by the target repository or crossing destination symlinks fail the run instead of being published or written through.
- Each run resets only the bot-owned `margin/*` branch to the base branch, so reruns update the same pull request idempotently.
- An empty diff reports `up-to-date`, resets any existing bot branch to the base, and opens no new pull request.
- The bot refuses to reuse a branch whose open pull request targets a different base branch.
- Conversion/report failures stop the run before remote branch or pull-request mutation; only a completed conversion and staged-diff check can reset an existing empty branch.

## Token and permissions

The workflow uses GitHub's automatic token; do not hardcode credentials.

| Permission | Purpose |
| --- | --- |
| `contents: write` | Create and push the bot-owned migration branch. |
| `pull-requests: write` | Create or update the migration pull request. |
| `issues: write` | Post feedback for issue-comment triggers. |

No additional secret is required with the public `maniculehq/margin` action. The target repository's `GITHUB_TOKEN` cannot read an unrelated private toolkit repository. Protected branch reviews and status checks still apply.

## Generated agent context

The deterministic generator writes `.cursorrules`, `.agents/prompts/margin-docs-maintenance.md`, and `.agents/prompts/margin-migration-review.md` from frontmatter, page titles, descriptions, navigation order, and site name. It uses no network access or model.

Local verification:

```sh
bun scripts/generate-agent-context.ts --docs-dir docs --out-dir . --check
```

Generated agent context is guidance for coding agents, not evidence that migrated documentation renders.
