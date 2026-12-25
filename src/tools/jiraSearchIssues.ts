import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { toMcpError } from "../util/errors.js";
import type { ToolContext } from "./registry.js";
import { searchIssuesPage } from "./searchCore.js";

const inputSchema = {
  jql: z
    .string()
    .min(1)
    .describe("JQL query, e.g. 'project = ABC AND status != Done ORDER BY updated DESC'"),
  startAt: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe("Index of the first issue to return (pagination offset, Server/DC only)"),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(25)
    .describe("Maximum number of issues to return (hard cap: 100)"),
  fields: z
    .array(z.string().min(1))
    .max(50)
    .optional()
    .describe(
      "Extra Jira field names merged into the compact card field set. " +
        "Raw JSON pass-through (e.g. '*all') is not supported on search.",
    ),
  nextPageToken: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Pagination token from a previous Cloud search response (ignored on Server/DC, use startAt there)",
    ),
};

/**
 * Server/DC: POST /rest/api/2/search with only the card fields (plus extras),
 * returning { total, startAt, maxResults, hasMore, nextStartAt, issues: [card...] }.
 *
 * Cloud: POST /rest/api/3/search/jql with token pagination (CHANGE-2046),
 * returning { issues, isLast, nextPageToken, hasMore } (no total/startAt/maxResults).
 */
export function registerJiraSearchIssues(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_search_issues",
    {
      title: "Search Jira issues",
      description:
        "Search issues with JQL and return compact issue cards (key, summary, type, " +
        "status, assignee, priority, labels, parent, updated). Use startAt/maxResults " +
        "to paginate. On Jira Cloud the search uses the new /search/jql endpoint with " +
        "token pagination (pass nextPageToken); on Server/DC use startAt.",
      inputSchema,
    },
    async (args) => {
      try {
        const body = await searchIssuesPage(ctx, {
          jql: args.jql,
          fields: args.fields,
          startAt: args.startAt,
          maxResults: args.maxResults,
          nextPageToken: args.nextPageToken,
        });
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}
