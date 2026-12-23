import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { mergeFields, projectIssueCards } from "../projection/issueCard.js";
import { JiraMcpError, toMcpError } from "../util/errors.js";
import { asRecord, type JiraJson } from "../util/json.js";
import type { ToolContext } from "./registry.js";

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

const RETIRED_SEARCH_HINT =
  "search endpoint retired on Jira Cloud (CHANGE-2046) — set JIRA_INSTANCE_TYPE=cloud or auto so the server routes to api/3/search/jql";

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
        const fields = mergeFields(args.fields);
        const { type } = await ctx.profile.resolve();

        if (type === "cloud") {
          const requestBody: Record<string, unknown> = {
            jql: args.jql,
            maxResults: args.maxResults,
            fields,
          };
          if (args.nextPageToken) requestBody.nextPageToken = args.nextPageToken;

          const payload = asRecord(
            await ctx.client.request<JiraJson>("api/3/search/jql", {
              method: "POST",
              body: requestBody,
            }),
          );

          const issues = Array.isArray(payload?.issues) ? payload.issues : [];
          const nextPageToken =
            typeof payload?.nextPageToken === "string" && payload.nextPageToken.length > 0
              ? payload.nextPageToken
              : null;
          const isLast =
            typeof payload?.isLast === "boolean" ? payload.isLast : nextPageToken === null;
          const hasMore = !isLast;

          const cloudBody = {
            issues: projectIssueCards(issues),
            isLast,
            nextPageToken: hasMore ? nextPageToken : null,
            hasMore,
          };
          return { content: [{ type: "text", text: JSON.stringify(cloudBody) }] };
        }

        let raw: JiraJson;
        try {
          raw = await ctx.client.request<JiraJson>("api/2/search", {
            method: "POST",
            body: {
              jql: args.jql,
              startAt: args.startAt,
              maxResults: args.maxResults,
              fields,
            },
          });
        } catch (err) {
          if (err instanceof JiraMcpError && err.code === "JIRA_410") {
            throw new JiraMcpError({ ...err.body, hint: RETIRED_SEARCH_HINT });
          }
          throw err;
        }
        const payload = asRecord(raw);

        const issues = Array.isArray(payload?.issues) ? payload.issues : [];
        const total = typeof payload?.total === "number" ? payload.total : issues.length;
        const startAt = typeof payload?.startAt === "number" ? payload.startAt : args.startAt;
        const maxResults =
          typeof payload?.maxResults === "number" ? payload.maxResults : args.maxResults;
        const returned = issues.length;
        const hasMore = startAt + returned < total;
        const nextStartAt = hasMore ? startAt + returned : null;

        const body = {
          total,
          startAt,
          maxResults,
          hasMore,
          nextStartAt,
          issues: projectIssueCards(issues),
        };
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}
