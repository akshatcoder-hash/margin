import type { RootContent } from "hast"
import { fromHtml } from "hast-util-from-html"
import { toHtml } from "hast-util-to-html"
import {
    foreignContent,
    html as parse5Html,
    Tokenizer,
    TokenizerMode,
} from "parse5"
import { find, html as htmlSchema } from "property-information"
import { DENIED_INTRINSICS, URL_BEARING_ATTRIBUTES } from "../ingest/validate"
import { isAllowedUrl } from "../types/docs"

/** Deepest element nesting the host parses when sanitizing isolate output;
 * real articles nest a few dozen levels. */
export const SANDBOX_MAX_HTML_DEPTH = 512
/** HTML elements whose end tags the parser generates implicitly. */
type TokenizerState = (typeof TokenizerMode)[keyof typeof TokenizerMode]
/** Start tags the parser handles by its table insertion modes. */
const TABLE_PARTS: ReadonlySet<string> = new Set([
    "caption",
    "col",
    "colgroup",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
])
/** End tags whose table-mode handling pops through table structure. */
const TABLE_END_TAGS: ReadonlySet<string> = new Set([
    "caption",
    "colgroup",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
])
const IMPLIED_END_TAGS: ReadonlySet<string> = new Set([
    "dd",
    "dt",
    "li",
    "optgroup",
    "option",
    "p",
    "rb",
    "rp",
    "rt",
    "rtc",
])
const VOID_ELEMENTS: ReadonlySet<string> = new Set([
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "source",
    "track",
    "wbr",
])

// INV-2 / §4.6 at the server boundary. The ingest AST pass only
// sees page MDX: snippet modules, page-local exports, computed
// attributes and dangerouslySetInnerHTML produce markup it never
// checks. So the isolate's HTML is parsed (as the browser would
// parse the snapshot slot) and held to the same rules, from the
// same constants: denied elements dropped with their content,
// on* and srcdoc attributes removed, URL-bearing attributes kept
// only when isAllowedUrl admits every value, iframes kept only
// with an https src. One addition: React's own
// <link rel="preload" as="image"> hint for the eager article
// image (ArticleImages) survives, since an image preload neither
// executes nor styles anything; every other <link> is dropped.
// Sanitized once per (version, page): the memo holds the result.
// Parsing is superlinear in nesting depth and the parser, walk
// and serializer all recurse, so depth is bounded first, in
// linear time and without building a tree: parse5's own HTML5
// tokenizer, so comments, CDATA, raw text (script, style...)
// and RCDATA (title, textarea) are tokenized as the parser will
// and never yield tags. On top of the tokens, an upper bound on
// the parser's stack of open elements:
// - a start tag opens an element, except void elements and
//   self-closed foreign (SVG/MathML) ones; HTML start tags that
//   the parser ignores or that implicitly close something only
//   overcount;
// - a start tag p/li/dd/dt/option closes the same element when
//   it is the current one, exactly as the parser does;
// - an end tag closes up to its matching element only through
//   elements the parser also pops on the way: foreign elements
//   while in foreign content, then only implied-end-tag HTML
//   elements (p, li, dd...). Anything else, or no match, closes
//   nothing, though the parser might pop more: overcounting;
// - foreign content is entered and left as the parser does it
//   (svg/math roots, integration points, parse5's causesExit
//   breakout tags, a stray </p> or </br>).
// Every pop here is a pop the parser makes too, so the bound can
// only overcount, which fails closed. Too deep, or any other
// sanitizer failure, is the page's: memoized like a throw, and
// served the declined fallback.
export function sanitizeRenderedHtml(html: string): string {
    const open: {
        name: string
        ns: parse5Html.NS
        point: boolean
    }[] = []
    const inForeign = () => {
        const top = open.at(-1)
        return top !== undefined && top.ns !== parse5Html.NS.HTML && !top.point
    }
    const leaveForeign = () => {
        while (inForeign()) open.pop()
    }
    const HTML = parse5Html.NS.HTML
    // Nearest open HTML element named in `names`, scanning down
    // from the current node; -1 at an HTML element in `stops`
    // first (scope boundaries) or at the bottom.
    const nearest = (names: readonly string[], stops: readonly string[]) => {
        for (let i = open.length - 1; i >= 0; i--) {
            const node = open[i]
            if (node?.ns !== HTML) continue
            if (names.includes(node.name)) return i
            if (stops.includes(node.name)) return -1
        }
        return -1
    }
    const TABLE_SCOPE = ["table", "template", "html"]
    const push = (name: string) => {
        open.push({ name, ns: HTML, point: false })
        if (open.length > SANDBOX_MAX_HTML_DEPTH)
            throw new Error(
                `markup nests deeper than ${SANDBOX_MAX_HTML_DEPTH} elements`,
            )
    }
    const textModes: Record<string, TokenizerState> = {
        title: TokenizerMode.RCDATA,
        textarea: TokenizerMode.RCDATA,
        style: TokenizerMode.RAWTEXT,
        xmp: TokenizerMode.RAWTEXT,
        iframe: TokenizerMode.RAWTEXT,
        noembed: TokenizerMode.RAWTEXT,
        noframes: TokenizerMode.RAWTEXT,
        // Scripting is on in the parser fromHtml runs.
        noscript: TokenizerMode.RAWTEXT,
        script: TokenizerMode.SCRIPT_DATA,
        plaintext: TokenizerMode.PLAINTEXT,
    }
    const ignore = () => undefined
    const tokenizer: Tokenizer = new Tokenizer(
        {},
        {
            onStartTag(token) {
                const name = token.tagName
                if (inForeign() && foreignContent.causesExit(token))
                    leaveForeign()
                const parent = open.at(-1)
                const ns =
                    inForeign() && parent
                        ? parent.ns
                        : name === "svg"
                          ? parse5Html.NS.SVG
                          : name === "math"
                            ? parse5Html.NS.MATHML
                            : parse5Html.NS.HTML
                if (ns === HTML && TABLE_PARTS.has(name)) {
                    // Table insertion modes (parse5's in table /
                    // body / row / cell / caption rules). With no
                    // table or template open the parser ignores
                    // these tags. In a template they insert as
                    // is. In a table they first close the open
                    // cell, row, section or caption as the parser
                    // does, then open the element with any
                    // implied tbody/tr/colgroup above it.
                    const context = nearest(["table", "template"], ["html"])
                    if (context === -1) return
                    if (open[context]?.name === "template") {
                        if (name !== "col") push(name)
                        return
                    }
                    const cell = nearest(["td", "th"], TABLE_SCOPE)
                    if (
                        (name === "td" || name === "th" || name === "tr") &&
                        cell !== -1
                    )
                        open.length = cell
                    const row = nearest(["tr"], TABLE_SCOPE)
                    if (name === "tr" && row !== -1) open.length = row
                    const section = nearest(
                        ["tbody", "thead", "tfoot"],
                        TABLE_SCOPE,
                    )
                    if (name === "td" || name === "th") {
                        if (row !== -1) open.length = row + 1
                        else if (section !== -1) {
                            open.length = section + 1
                            push("tr")
                        } else {
                            open.length = context + 1
                            push("tbody")
                            push("tr")
                        }
                    } else if (name === "tr") {
                        if (section !== -1) open.length = section + 1
                        else {
                            open.length = context + 1
                            push("tbody")
                        }
                    } else open.length = context + 1
                    if (name === "col") push("colgroup")
                    else push(name)
                    tokenizer.inForeignNode = inForeign()
                    return
                }
                if (ns === parse5Html.NS.HTML) {
                    if (VOID_ELEMENTS.has(name)) return
                    if (
                        parent?.ns === parse5Html.NS.HTML &&
                        (parent.name === name
                            ? ["p", "li", "option", "dd", "dt"].includes(name)
                            : (name === "dd" || name === "dt") &&
                              (parent.name === "dd" || parent.name === "dt"))
                    )
                        open.pop()
                    open.push({ name, ns, point: false })
                    const mode = textModes[name]
                    if (mode !== undefined) tokenizer.state = mode
                } else {
                    if (token.selfClosing) return
                    open.push({
                        name,
                        ns,
                        point: foreignContent.isIntegrationPoint(
                            token.tagID,
                            ns,
                            token.attrs,
                        ),
                    })
                }
                if (open.length > SANDBOX_MAX_HTML_DEPTH)
                    throw new Error(
                        `markup nests deeper than ${SANDBOX_MAX_HTML_DEPTH} elements`,
                    )
                tokenizer.inForeignNode = inForeign()
            },
            onEndTag(token) {
                const name = token.tagName
                if (inForeign() && (name === "p" || name === "br"))
                    leaveForeign()
                let foreignPhase = inForeign()
                for (let i = open.length - 1; i >= 0; i--) {
                    const node = open[i]
                    if (!node) break
                    if (foreignPhase && node.ns !== parse5Html.NS.HTML) {
                        if (node.name.toLowerCase() === name) {
                            open.length = i
                            break
                        }
                        continue
                    }
                    foreignPhase = false
                    // Table end tags close through whatever the
                    // parser's table modes pop: </table> back to
                    // its table (inside template-free scope), a
                    // row, section, cell or caption back to
                    // itself within its table, a colgroup only
                    // when current.
                    if (TABLE_END_TAGS.has(name)) {
                        const index =
                            name === "colgroup"
                                ? open.at(-1)?.name === "colgroup" &&
                                  open.at(-1)?.ns === HTML
                                    ? open.length - 1
                                    : -1
                                : nearest(
                                      [name],
                                      name === "table"
                                          ? ["template", "html"]
                                          : TABLE_SCOPE,
                                  )
                        if (index !== -1) open.length = index
                        break
                    }
                    if (node.name === name) {
                        open.length = i
                        break
                    }
                    if (
                        node.ns !== parse5Html.NS.HTML ||
                        !IMPLIED_END_TAGS.has(node.name)
                    )
                        break
                }
                tokenizer.inForeignNode = inForeign()
            },
            onComment: ignore,
            onDoctype: ignore,
            onEof: ignore,
            onCharacter: ignore,
            onNullCharacter: ignore,
            onWhitespaceCharacter: ignore,
        },
    )
    tokenizer.write(html, true)
    // verbose: attribute source spans, for srcset (below).
    const tree = fromHtml(html, {
        fragment: true,
        verbose: true,
    })
    const clean = <T extends RootContent>(
        nodes: T[],
        sourceHtml: string,
    ): T[] =>
        nodes.filter((node) => {
            if (node.type !== "element") return true
            const tag = node.tagName.toLowerCase()
            const { rel, as, src } = node.properties
            if (
                tag === "link"
                    ? !(
                          Array.isArray(rel) &&
                          rel.length === 1 &&
                          rel[0] === "preload" &&
                          as === "image"
                      )
                    : DENIED_INTRINSICS.has(tag) ||
                      (tag === "iframe" &&
                          !(
                              typeof src === "string" &&
                              /^https:\/\//i.test(src.trim())
                          ))
            )
                return false
            for (const [key, value] of Object.entries(node.properties)) {
                const attribute = find(htmlSchema, key).attribute.toLowerCase()
                if (/^on/.test(attribute) || attribute === "srcdoc") {
                    delete node.properties[key]
                    continue
                }
                if (
                    !URL_BEARING_ATTRIBUTES.has(attribute) &&
                    attribute !== "imagesrcset"
                )
                    continue
                if (!attribute.endsWith("srcset")) {
                    if (
                        (Array.isArray(value) ? value : [value]).some(
                            (entry) => !isAllowedUrl(String(entry)),
                        )
                    )
                        delete node.properties[key]
                    continue
                }
                // srcset: the parser split the decoded list at
                // every comma, but a candidate URL may contain
                // commas, and the split loses which commas
                // separated candidates. Re-read the attribute's
                // own source (its value re-decoded as a plain
                // attribute) by HTML's rules: a URL is a run of
                // non-whitespace whose trailing commas end it,
                // else descriptors run to the next comma. Every
                // candidate's URL must pass; the list is kept
                // exactly as authored.
                const span = node.data?.position?.properties?.[key]
                const source =
                    span?.start.offset !== undefined &&
                    span.end.offset !== undefined
                        ? sourceHtml.slice(span.start.offset, span.end.offset)
                        : null
                const reread =
                    source === null
                        ? null
                        : fromHtml(
                              `<i data-srcset=${source.includes("=") ? source.slice(source.indexOf("=") + 1) : '""'}>`,
                              { fragment: true },
                          ).children[0]
                const list =
                    reread?.type === "element" &&
                    typeof reread.properties.dataSrcset === "string"
                        ? reread.properties.dataSrcset
                        : null
                const urls: string[] = []
                let rest = list ?? ""
                for (;;) {
                    rest = rest.replace(/^[\s,]+/, "")
                    const url = /^\S+/.exec(rest)?.[0]
                    if (!url) break
                    rest = rest.slice(url.length)
                    urls.push(url.replace(/,+$/, ""))
                    if (!url.endsWith(","))
                        rest = rest.slice(
                            rest.includes(",")
                                ? rest.indexOf(",") + 1
                                : rest.length,
                        )
                }
                if (list === null || urls.some((url) => !isAllowedUrl(url)))
                    delete node.properties[key]
                else node.properties[key] = list
            }
            node.children = clean(node.children, sourceHtml)
            if (node.content)
                node.content.children = clean(node.content.children, sourceHtml)
            return true
        })
    tree.children = clean(tree.children, html)
    const serialized = toHtml(tree)
    const reparsed = fromHtml(serialized, {
        fragment: true,
        verbose: true,
    })
    reparsed.children = clean(reparsed.children, serialized)
    return toHtml(reparsed)
}
