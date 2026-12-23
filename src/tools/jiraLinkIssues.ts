import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { toMcpError } from "../util/errors.js";
import type { ToolContext } from "./registry.js";

/**
 * POST /rest/api/2/issueLink — link two issues with a named link type.
 * Jira requires type + inwardIssue + outwardIssue (201, empty body).
 */
export function registerJiraLinkIssues(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_link_issues",
    {
      title: "Link Jira issues",
      description:
        "Create a link between two issues. Jira's issueLink endpoint requires BOTH " +
        "inwardIssueKey and outwardIssueKey plus the link type name — e.g. " +
        "linkType 'Relates', inwardIssueKey 'ABC-1', outwardIssueKey 'ABC-2'.",
      inputSchema: {
        linkType: z
          .string()
          .min(1)
          .describe("Link type name, e.g. 'Relates', 'Blocks', 'Duplicates'"),
        inwardIssueKey: z
          .string()
          .min(1)
          .describe("The inward side of the link (e.g. the blocked issue for 'Blocks')"),
        outwardIssueKey: z
          .string()
          .min(1)
          .describe("The outward side of the link (e.g. the blocking issue)"),
      },
    },
    async (args) => {
      try {
        const body = {
          type: { name: args.linkType },
          inwardIssue: { key: args.inwardIssueKey },
          outwardIssue: { key: args.outwardIssueKey },
        };
        await ctx.client.request("api/2/issueLink", { method: "POST", body });
        const text = `Linked ${args.inwardIssueKey} -> ${args.outwardIssueKey} (type: ${args.linkType})`;
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}
