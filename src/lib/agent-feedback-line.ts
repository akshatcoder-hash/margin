import { isSurfaceEnabled } from "@/lib/agent.config"
import { DOCS_AGENT_FEEDBACK_KINDS } from "@/types/constants"

/** One copy-pasteable instruction for agents that have not connected to MCP.
 * Null when feedback is disabled; the MCP mention disappears independently
 * when MCP is disabled and the HTTP endpoint remains. */
export function agentFeedbackLine(
    siteUrl: string,
    pageUrl?: string,
): string | null {
    if (!isSurfaceEnabled("feedback")) return null
    const action = isSurfaceEnabled("mcp")
        ? "use the submit_feedback MCP tool or POST"
        : "POST"
    const url = pageUrl ?? "<absolute-page-url>"
    const example = `{"url":"${url}","kind":"outdated","message":"what is wrong"}`
    return `If this page is wrong, outdated or unclear, ${action} ${siteUrl}/api/agent/feedback with JSON ${example}; kind is one of ${DOCS_AGENT_FEEDBACK_KINDS.join(", ")}.`
}
