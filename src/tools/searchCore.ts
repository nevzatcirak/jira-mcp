import { mergeFields, projectIssueCards } from "../projection/issueCard.js";
import { JiraMcpError } from "../util/errors.js";
import { asRecord, type JiraJson } from "../util/json.js";
import { tokenPageMeta } from "../util/pagination.js";
import type { ToolContext } from "./registry.js";

export const RETIRED_SEARCH_HINT =
  "search endpoint retired on Jira Cloud (CHANGE-2046) — set JIRA_INSTANCE_TYPE=cloud or auto so the server routes to api/3/search/jql";

export interface SearchPageRequest {
  jql: string;
  fields?: readonly string[];
  startAt?: number;
  maxResults?: number;
  nextPageToken?: string;
}

/**
 * Shared JQL search core used by jira_search_issues and jira_run_saved_filter.
 *
 * Server/DC: POST /rest/api/2/search with only the card fields (plus extras),
 * returning { total, startAt, maxResults, hasMore, nextStartAt, issues: [card...] }.
 *
 * Cloud: POST /rest/api/3/search/jql with token pagination (CHANGE-2046),
 * returning { issues, isLast, nextPageToken, hasMore } (no total/startAt/maxResults).
 */
export async function searchIssuesPage(
  ctx: ToolContext,
  args: SearchPageRequest,
): Promise<Record<string, unknown>> {
  const fields = mergeFields(args.fields);
  const startAt = args.startAt ?? 0;
  const maxResults = args.maxResults ?? 25;
  const { type } = await ctx.profile.resolve();

  if (type === "cloud") {
    const requestBody: Record<string, unknown> = {
      jql: args.jql,
      maxResults,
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
    const meta = tokenPageMeta(payload, args.nextPageToken);

    return {
      issues: projectIssueCards(issues),
      ...meta,
    };
  }

  let raw: JiraJson;
  try {
    raw = await ctx.client.request<JiraJson>("api/2/search", {
      method: "POST",
      body: {
        jql: args.jql,
        startAt,
        maxResults,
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
  const responseStartAt = typeof payload?.startAt === "number" ? payload.startAt : startAt;
  const responseMaxResults =
    typeof payload?.maxResults === "number" ? payload.maxResults : maxResults;
  const returned = issues.length;
  const hasMore = responseStartAt + returned < total;
  const nextStartAt = hasMore ? responseStartAt + returned : null;

  return {
    total,
    startAt: responseStartAt,
    maxResults: responseMaxResults,
    hasMore,
    nextStartAt,
    issues: projectIssueCards(issues),
  };
}
