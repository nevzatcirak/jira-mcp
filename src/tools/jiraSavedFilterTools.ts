import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { truncateText } from "../projection/issueDetail.js";
import { JiraMcpError, toMcpError } from "../util/errors.js";
import { asRecord, asString } from "../util/json.js";
import type { ToolContext } from "./registry.js";
import { searchIssuesPage } from "./searchCore.js";

const DEFAULT_MAX_RESULTS = 25;
const MAX_RESULTS_CAP = 100;
const FILTER_TEXT_MAX_CHARS = 200;

export interface SavedFilterOwner {
  name?: string;
  accountId?: string;
  displayName?: string;
}

export interface SavedFilterView {
  id: string | null;
  name: string | null;
  description?: string;
  owner?: SavedFilterOwner;
  jql: string | null;
  favourite?: boolean;
  viewUrl?: string;
}

function truncatedString(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return truncateText(value, FILTER_TEXT_MAX_CHARS).text;
}

function mapOwner(raw: unknown): SavedFilterOwner | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const owner: SavedFilterOwner = {};
  const name = asString(record.name);
  if (name !== null && name.length > 0) owner.name = name;
  const accountId = asString(record.accountId);
  if (accountId !== null && accountId.length > 0) owner.accountId = accountId;
  const displayName = asString(record.displayName);
  if (displayName !== null && displayName.length > 0) owner.displayName = displayName;
  return Object.keys(owner).length > 0 ? owner : undefined;
}

/** Flatten a Jira filter object into the compact list view. */
export function projectSavedFilter(raw: unknown, baseUrl?: string | null): SavedFilterView {
  const record = asRecord(raw) ?? {};
  const rawId = record.id;
  const id = asString(rawId) ?? (typeof rawId === "number" ? String(rawId) : null);
  const filter: SavedFilterView = {
    id,
    name: asString(record.name),
    jql: asString(record.jql),
  };
  const description = truncatedString(record.description);
  if (description !== undefined) filter.description = description;
  const owner = mapOwner(record.owner);
  if (owner !== undefined) filter.owner = owner;
  if (typeof record.favourite === "boolean") filter.favourite = record.favourite;
  const viewUrl =
    truncatedString(record.viewUrl) ??
    (baseUrl !== undefined && baseUrl !== null && id !== null
      ? truncatedString(`${baseUrl}/issues/?filter=${encodeURIComponent(id)}`)
      : undefined);
  if (viewUrl !== undefined) filter.viewUrl = viewUrl;
  return filter;
}

function apiVersionFor(type: "cloud" | "server"): "3" | "2" {
  return type === "cloud" ? "3" : "2";
}

function assertMaxResults(maxResults: number): void {
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_RESULTS_CAP) {
    throw new JiraMcpError({
      code: "INVALID_ARGUMENT",
      message: `maxResults must be an integer between 1 and ${MAX_RESULTS_CAP}`,
      hint: `Use a value from 1 to ${MAX_RESULTS_CAP}.`,
    });
  }
}

/**
 * GET /rest/api/{3|2}/filter/favourite — read-only favourite filters,
 * client-side name filter and slicing (the endpoint returns an unpaginated array).
 */
export function registerJiraListSavedFilters(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_list_saved_filters",
    {
      title: "List saved Jira filters",
      description:
        "Read-only list of the calling user's favourite/saved Jira filters. Returns " +
        "{count, filters: [{id, name, description?, owner?: {name?, accountId?, displayName?}, " +
        "jql, favourite?, viewUrl?}], truncated?}. `name` filters case-insensitively on the " +
        "filter name (client-side); maxResults defaults to 25 (hard cap 100) and `truncated:true` " +
        "is added when more filters matched. No favourite filters returns count: 0, filters: [].",
      inputSchema: {
        name: z
          .string()
          .min(1)
          .optional()
          .describe("Case-insensitive substring filter on the saved filter name (client-side)"),
        maxResults: z
          .number()
          .int()
          .min(1)
          .max(MAX_RESULTS_CAP)
          .default(DEFAULT_MAX_RESULTS)
          .describe("Maximum number of filters to return (hard cap: 100)"),
      },
    },
    async (args) => {
      try {
        const maxResults = args.maxResults ?? DEFAULT_MAX_RESULTS;
        assertMaxResults(maxResults);
        const { type } = await ctx.profile.resolve();
        const raw = await ctx.client.request(`api/${apiVersionFor(type)}/filter/favourite`);
        const rawFilters = Array.isArray(raw) ? raw : [];
        const needle = args.name?.trim().toLowerCase() ?? "";
        const matched =
          needle.length > 0
            ? rawFilters.filter((item) => {
                const name = asString(asRecord(item)?.name);
                return name !== null && name.toLowerCase().includes(needle);
              })
            : rawFilters;
        const filters = matched
          .slice(0, maxResults)
          .map((item) => projectSavedFilter(item, ctx.config.baseUrl));
        const body: Record<string, unknown> = { count: filters.length, filters };
        if (matched.length > filters.length) body.truncated = true;
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

/**
 * GET /rest/api/{3|2}/filter/{id} -> jql, then run the shared search core
 * (same cards and pagination as jira_search_issues) and prepend `filter`.
 */
export function registerJiraRunSavedFilter(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_run_saved_filter",
    {
      title: "Run a saved Jira filter",
      description:
        "Read-only: load a saved filter by id (GET filter/{id}), then run its JQL through " +
        "the same search core as jira_search_issues (compact issue cards; Cloud api/3 " +
        "search/jql token pagination, Server/DC api/2 search startAt pagination). Returns " +
        "the search result plus a leading filter:{id, name, jql}. Empty results are normal. " +
        "Use jira_list_saved_filters to find a filter id.",
      inputSchema: {
        filterId: z.string().min(1).describe("Saved filter id from jira_list_saved_filters"),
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
          .max(MAX_RESULTS_CAP)
          .default(DEFAULT_MAX_RESULTS)
          .describe("Maximum number of issues to return (hard cap: 100)"),
        fields: z
          .array(z.string().min(1))
          .max(50)
          .optional()
          .describe(
            "Extra Jira field names merged into the compact card field set, same as jira_search_issues.",
          ),
      },
    },
    async (args) => {
      try {
        const startAt = args.startAt ?? 0;
        const maxResults = args.maxResults ?? DEFAULT_MAX_RESULTS;
        assertMaxResults(maxResults);
        const { type } = await ctx.profile.resolve();
        const apiVersion = apiVersionFor(type);
        const rawFilter = asRecord(
          await ctx.client.request(
            `api/${apiVersion}/filter/${encodeURIComponent(args.filterId)}`,
          ),
        );
        const jql = asString(rawFilter?.jql);
        if (jql === null || jql.trim().length === 0) {
          throw new JiraMcpError({
            code: "INVALID_ARGUMENT",
            message: `Filter '${args.filterId}' did not include a JQL query`,
            hint: "Check the filter in Jira or use jira_list_saved_filters.",
          });
        }
        const rawId = rawFilter?.id;
        const id =
          asString(rawId) ?? (typeof rawId === "number" ? String(rawId) : args.filterId);
        const name = asString(rawFilter?.name);
        const searchBody = await searchIssuesPage(ctx, {
          jql,
          fields: args.fields,
          startAt,
          maxResults,
        });
        const body = {
          filter: { id, name, jql },
          ...searchBody,
        };
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}
