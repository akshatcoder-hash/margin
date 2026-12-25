# Set content signals and crawler policy

Configure intended uses of public documentation through `x-margin.agents.contentSignals` and named collection-crawler exclusions through `x-margin.agents.robots.disallow` in `docs.json`. These settings publish policy; they do not restrict access.

## Do this

Run this command from the documentation repository root to permit search and AI input, decline training, and disallow GPTBot. The command preserves other configuration keys.

```bash
python3 - <<'PY'
import json
from pathlib import Path

path = Path('docs.json')
config = json.loads(path.read_text())
agents = config.setdefault('x-margin', {}).setdefault('agents', {})
signals = agents.setdefault('contentSignals', {})
signals.update(search=True, aiInput=True, aiTrain=False)
robots = agents.setdefault('robots', {})
robots['disallow'] = sorted(set(robots.get('disallow', [])) | {'GPTBot'})
path.write_text(json.dumps(config, indent=2) + '\n')
PY
```

Publish the updated `docs.json` through the site's normal deployment process, then run the verification commands against that deployment.

## Facts

- `x-margin.agents.contentSignals.search` accepts JSON `true` or `false`, defaults to `true`, and declares use for search.
- `x-margin.agents.contentSignals.aiInput` accepts JSON `true` or `false`, defaults to `true`, and declares use as input to AI systems.
- `x-margin.agents.contentSignals.aiTrain` accepts JSON `true` or `false`, defaults to `true`, and declares use for training AI models.
- Each omitted content-signal field defaults independently to `true`, even when `x-margin.agents` is absent.
- `true` serializes as `yes`; `false` serializes as `no`. The serialized token order is `search`, `ai-input`, `ai-train`.
- The example configuration produces `Content-Signal: search=yes, ai-input=yes, ai-train=no`.
- The discovery middleware adds `Content-Signal` to successful (`2xx`) `GET` and `HEAD` responses with HTML, Markdown, or plain-text content types when the site configuration resolves.
- `/robots.txt` repeats the serialized `Content-Signal` in each user-agent group.
- `/robots.txt` contains groups for `*`, `GPTBot`, `ChatGPT-User`, `OAI-SearchBot`, `ClaudeBot`, `Claude-User`, `PerplexityBot`, `Google-Extended`, `Applebot-Extended`, and `CCBot`.
- By default each `/robots.txt` group contains an `Allow` directive scoped to the site's URL path; a root-hosted site uses `/`.
- `x-margin.agents.robots.disallow` accepts only `GPTBot`, `OAI-SearchBot`, `ClaudeBot`, `PerplexityBot`, `Google-Extended`, `Applebot-Extended`, and `CCBot`; it defaults to an empty array.
- A token in `robots.disallow` changes that named group's `Allow` directive to `Disallow` for the same site path.
- The wildcard group keeps `Allow`, so normal search engines remain able to crawl.
- `ChatGPT-User`, `Claude-User`, and `Perplexity-User` are user-triggered fetchers and cannot be named in `robots.disallow`.
- `/robots.txt` advertises the site's `sitemap.xml`.
- A crawler selects the most specific matching user-agent group; repeating `Content-Signal` avoids dependence on wildcard-group inheritance.
- Content signals and crawler policy are site configuration, not per-page frontmatter overrides.

## Not supported

- Content signals and robots directives do not authenticate requests, block downloads, prevent copying of public content, make public pages private, or guarantee client compliance. Private content requires separate access controls.
- `x-margin.agents.contentSignals` has no separate citation permission field. `aiInput` does not require an answer to cite documentation.
- `x-margin.agents` does not expose custom `User-agent` or crawl-delay settings beyond the disallow list.
- Setting `aiTrain: false` alone does not generate a `Disallow` rule or deny crawler requests.
- `markdownFrontmatter`, `indexPreamble`, and `assistantMarkdown` do not add permission categories.
- Content policy is not emitted as a Markdown-body YAML frontmatter field or an `agent-signals` comment field.
- `Content-Signal` is not guaranteed on redirects, errors, or response types outside HTML, Markdown, and plain text.

## Verify

Set `SITE_URL` to the deployed documentation URL, including any base path and without a trailing slash. Fetch the home page headers and the crawler file:

```bash
SITE_URL="https://docs.example.com"
curl --fail --silent --show-error \
  --dump-header - \
  --output /dev/null \
  "$SITE_URL/"
curl --fail --silent --show-error \
  "$SITE_URL/robots.txt"
```

The home page response must contain `Content-Signal: search=yes, ai-input=yes, ai-train=no` for the example configuration; header names may be lowercase. Every `/robots.txt` user-agent group must contain the same signal. Each disallowed named group must contain `Disallow` with the documentation site's base path; the wildcard and user-triggered fetcher groups must keep `Allow` for that path. If the output differs, check that the requested deployment contains the updated `docs.json`.
