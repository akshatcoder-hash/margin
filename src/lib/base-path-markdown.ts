import { LRUCache } from "lru-cache"
import { remark } from "remark"
import { visit } from "unist-util-visit"
import { withBase } from "./base-path"

type CodeRange = readonly [number, number]

let markdownDestination: RegExp | undefined
let markdownParser: ReturnType<typeof remark> | undefined
let codeRangeCache: LRUCache<string, CodeRange[]> | undefined

function markdownDestinationPattern(): RegExp {
    if (markdownDestination) return markdownDestination
    // A destination that starts with one "/" (not "//" or "/\\", which name
    // another host), up to where the destination ends.
    const rootRelative = String.raw`\/(?![/\\])[^\s)"'>]*`
    // Each destination form names its lead and destination groups. Code is
    // excluded by parser positions below: a regex cannot tell a multi-line
    // code span or an indented block from prose.
    markdownDestination = new RegExp(
        [
            // [text](/x) and ![alt](/x), angle-bracketed or not.
            String.raw`(?<linkLead>\]\(\s*<?)(?<link>${rootRelative})`,
            // src="/x", href='/x' in inline HTML.
            String.raw`(?<htmlLead>\b(?:src|href)\s*=\s*["'])(?<html>${rootRelative})`,
            // [ref]: /x
            String.raw`(?<refLead>^ {0,3}\[[^\]]+\]:\s*<?)(?<ref>${rootRelative})`,
        ].join("|"),
        "gm",
    )
    return markdownDestination
}

function markdownCodeRanges(markdown: string): CodeRange[] {
    let cache = codeRangeCache
    if (!cache) {
        // Parsing positions costs more than the rewrite itself on a large
        // page. Stored agent markdown is immutable, so share one parse across
        // the hosts and repeated reads that serve it; bound the copies the
        // string keys pin.
        cache = new LRUCache<string, CodeRange[]>({
            max: 256,
            maxSize: 8_000_000,
            sizeCalculation: (_ranges, markdown) =>
                Math.max(1, markdown.length),
        })
        codeRangeCache = cache
    }
    const cached = cache.get(markdown)
    if (cached) return cached
    const ranges: CodeRange[] = []
    if (!markdownParser) markdownParser = remark()
    visit(markdownParser.parse(markdown), (node) => {
        if (
            (node.type === "code" || node.type === "inlineCode") &&
            node.position?.start.offset !== undefined &&
            node.position.end.offset !== undefined
        )
            ranges.push([node.position.start.offset, node.position.end.offset])
    })
    ranges.sort((a, b) => a[0] - b[0])
    cache.set(markdown, ranges)
    return ranges
}

function inCodeRange(ranges: CodeRange[], offset: number): boolean {
    let low = 0
    let high = ranges.length
    while (low < high) {
        const middle = Math.floor((low + high) / 2)
        const [start, end] = ranges[middle]
        if (offset < start) high = middle
        else if (offset >= end) low = middle + 1
        else return true
    }
    return false
}

export function withBaseInMarkdown(markdown: string, base: string): string {
    if (!base) return markdown
    let ranges: CodeRange[] | undefined
    let prefixed = ""
    let from = 0
    for (const match of markdown.matchAll(markdownDestinationPattern())) {
        const groups = match.groups ?? {}
        const lead = groups.linkLead ?? groups.htmlLead ?? groups.refLead
        const destination = groups.link ?? groups.html ?? groups.ref
        if (lead === undefined || destination === undefined) continue
        ranges ??= markdownCodeRanges(markdown)
        if (inCodeRange(ranges, match.index)) continue
        prefixed += `${markdown.slice(from, match.index)}${lead}${withBase(destination, base)}`
        from = match.index + match[0].length
    }
    return `${prefixed}${markdown.slice(from)}`
}
