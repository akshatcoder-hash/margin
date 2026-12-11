export const AUDIT_SCHEMA_VERSION = 1

export type AuditSeverity = "info" | "warning" | "error"

export type AuditDimension =
    | "token-efficiency"
    | "agent-readability"
    | "metadata"

export interface AuditFinding {
    rule: string
    dimension: AuditDimension
    severity: AuditSeverity
    /** Points deducted from the dimension named above. */
    deduction: number
    message: string
    rationale: string
    recommendation: string
    path?: string
}

export interface AuditFileMetrics {
    words: number
    characters: number
    /** Rough size signal: ceil(Markdown source characters / 4), not a tokenizer count. */
    estimatedTokens: number
    sentences: number
    averageSentenceWords: number
    fillerPhrases: number
    repeatedSentences: number
    duplicateParagraphs: number
    headings: number
    codeBlocks: number
    unlabeledCodeBlocks: number
    codeLines: number
    imagesWithoutAlt: number
    nonDescriptiveLinks: number
}

export interface AuditFileReport {
    path: string
    kind: "page" | "snippet"
    /** Path of the companion Markdown agents receive instead of the MDX body. */
    agentRendition: string | null
    score: number
    dimensions: Record<AuditDimension, number>
    metrics: AuditFileMetrics
    findings: AuditFinding[]
}

interface AuditConfigBase {
    findings: AuditFinding[]
}

export type AuditConfigReport = AuditConfigBase &
    (
        | {
              status: "absent"
              path: null
              format: null
              score: null
          }
        | {
              status: "parsed"
              path: string
              format: "docs.json" | "mint.json"
              score: number
          }
        | {
              status: "invalid"
              path: string
              format: "docs.json" | "mint.json"
              score: number
          }
    )

export interface AuditSummary {
    filesAudited: number
    snippetsAudited: number
    findings: number
    errors: number
    warnings: number
    info: number
    words: number
    /** Aggregate rough size signal. Never compare it as an exact token count. */
    estimatedTokens: number
    averageSentenceWords: number
    fillerPhrasesPerThousandWords: number
    repeatedSentences: number
    duplicateParagraphs: number
}

export interface AuditReport {
    schemaVersion: typeof AUDIT_SCHEMA_VERSION
    tool: "margin-audit"
    root: string
    score: number
    dimensions: Record<AuditDimension, number>
    summary: AuditSummary
    config: AuditConfigReport
    files: AuditFileReport[]
    findings: AuditFinding[]
    scoring: {
        version: 1
        tokenEstimate: string
        formula: string
        dimensionWeights: Record<AuditDimension, number>
    }
}

export interface AuditOptions {
    /** Estimated-token count above which a page is considered large. */
    largePageTokens: number
    /** Optional configuration path, resolved against the audited root unless absolute. */
    configPath?: string
}
