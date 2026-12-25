import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { pageMeta } from "../agile/agileClient.js";
import { truncateText } from "../projection/issueDetail.js";
import { JiraMcpError, toMcpError } from "../util/errors.js";
import { asRecord, asString } from "../util/json.js";
import type { ToolContext } from "./registry.js";

const CHANGELOG_VALUE_MAX_CHARS = 200;

const EXPAND_FALLBACK_NOTE =
  "Changelog was read via expand=changelog because the dedicated changelog endpoint was not " +
  "available (HTTP 404). Jira may cap expanded changelog entries, so this history may be incomplete.";

const inputSchema = {
  issueKey: z.string().min(1).describe("Issue key, e.g. 'ABC-123'"),
  startAt: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe("Index of the first changelog history to return (default 0)"),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(25)
    .describe("Maximum number of changelog histories to return (hard cap: 100)"),
};

type ChangelogItemView = Record<string, unknown>;

interface ChangelogAuthorView {
  name?: string;
  accountId?: string;
  displayName?: string;
}

interface ChangelogHistoryView {
  id: string | null;
  created: string | null;
  author: ChangelogAuthorView;
  items: ChangelogItemView[];
}

interface NormalizedArgs {
  issueKey: string;
  startAt: number;
  maxResults: number;
}

function optionalTruncated(value: unknown): string | undefined {
  if (typeof value === "string") {
    return truncateText(value, CHANGELOG_VALUE_MAX_CHARS).text;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

function mapAuthor(raw: unknown): ChangelogAuthorView {
  const record = asRecord(raw);
  if (!record) return {};
  const author: ChangelogAuthorView = {};
  const name = asString(record.name);
  if (name !== null && name.length > 0) author.name = name;
  const accountId = asString(record.accountId);
  if (accountId !== null && accountId.length > 0) author.accountId = accountId;
  const displayName = asString(record.displayName);
  if (displayName !== null && displayName.length > 0) author.displayName = displayName;
  return author;
}

function mapItem(raw: unknown): ChangelogItemView | null {
  const record = asRecord(raw);
  if (!record) return null;
  const field = asString(record.field);
  if (field === null || field.length === 0) return null;
  const entries: Array<[string, string]> = [["field", field]];
  const fieldType = asString(record.fieldtype) ?? asString(record.fieldType);
  if (fieldType !== null) entries.push(["fieldType", fieldType]);
  const from = optionalTruncated(record.from);
  if (from !== undefined) entries.push(["from", from]);
  const fromString = optionalTruncated(record.fromString);
  if (fromString !== undefined) entries.push(["fromString", fromString]);
  const to = optionalTruncated(record.to);
  if (to !== undefined) entries.push(["to", to]);
  const toStringValue = optionalTruncated(record.toString);
  if (toStringValue !== undefined) entries.push(["toString", toStringValue]);
  return Object.fromEntries(entries);
}

function mapHistory(raw: unknown): ChangelogHistoryView {
  const record = asRecord(raw) ?? {};
  const rawId = record.id;
  const id =
    typeof rawId === "string"
      ? rawId
      : typeof rawId === "number"
        ? String(rawId)
        : null;
  const created = asString(record.created);
  const rawItems = Array.isArray(record.items) ? record.items : [];
  const items: ChangelogItemView[] = [];
  for (const rawItem of rawItems) {
    const item = mapItem(rawItem);
    if (item !== null) items.push(item);
  }
  return { id, created, author: mapAuthor(record.author), items };
}

function extractRawHistories(payload: Record<string, unknown> | null): unknown[] {
  if (Array.isArray(payload?.values)) return payload.values;
  if (Array.isArray(payload?.histories)) return payload.histories;
  return [];
}

async function requestChangelogEndpoint(
  ctx: ToolContext,
  apiVersion: "2" | "3",
  args: NormalizedArgs,
): Promise<Record<string, unknown>> {
  const payload = asRecord(
    await ctx.client.request(
      `api/${apiVersion}/issue/${encodeURIComponent(args.issueKey)}/changelog`,
      {
        query: { startAt: args.startAt, maxResults: args.maxResults },
      },
    ),
  );
  const rawHistories = extractRawHistories(payload);
  const meta = pageMeta(payload, args.startAt, args.maxResults, rawHistories.length);
  const hasMore =
    typeof payload?.isLast === "boolean" ? !payload.isLast : meta.hasMore;
  return {
    issueKey: args.issueKey,
    source: "changelog-endpoint",
    total: meta.total,
    startAt: meta.startAt,
    maxResults: meta.maxResults,
    hasMore,
    nextStartAt: hasMore ? meta.startAt + rawHistories.length : null,
    histories: rawHistories.map(mapHistory),
  };
}

async function requestExpandFallback(
  ctx: ToolContext,
  args: NormalizedArgs,
): Promise<Record<string, unknown>> {
  const payload = asRecord(
    await ctx.client.request(`api/2/issue/${encodeURIComponent(args.issueKey)}`, {
      query: { expand: "changelog", fields: "summary" },
    }),
  );
  const changelog = asRecord(payload?.changelog);
  const rawHistories = Array.isArray(changelog?.histories)
    ? changelog.histories
    : [];
  const reportedTotal =
    typeof changelog?.total === "number" ? changelog.total : rawHistories.length;
  const available = rawHistories.length;
  const slice = rawHistories.slice(args.startAt, args.startAt + args.maxResults);
  const hasMore = args.startAt + slice.length < available;
  return {
    issueKey: args.issueKey,
    source: "expand",
    total: reportedTotal,
    startAt: args.startAt,
    maxResults: args.maxResults,
    hasMore,
    nextStartAt: hasMore ? args.startAt + slice.length : null,
    histories: slice.map(mapHistory),
    truncated: true,
    note: EXPAND_FALLBACK_NOTE,
  };
}

/**
 * Read-only issue changelog.
 * Cloud: GET api/3/issue/{key}/changelog (startAt/maxResults).
 * Server/DC: GET api/2/issue/{key}/changelog; on HTTP 404 falls back to
 * GET api/2/issue/{key}?expand=changelog&fields=summary and marks the result
 * truncated (Jira may cap expanded histories).
 */
export function registerJiraGetIssueChangelog(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_get_issue_changelog",
    {
      title: "Get issue changelog",
      description:
        "Read-only issue history (who changed which field, when, from -> to). Cloud uses " +
        "GET /rest/api/3/issue/{key}/changelog; Server/DC uses /rest/api/2/.../changelog " +
        "and falls back to expand=changelog on 404 (then truncated:true). Long field values " +
        "are truncated to 200 chars; missing author details are omitted.",
      inputSchema,
    },
    async (args) => {
      try {
        const normalized: NormalizedArgs = {
          issueKey: args.issueKey,
          startAt: args.startAt ?? 0,
          maxResults: args.maxResults ?? 25,
        };
        const { type } = await ctx.profile.resolve();
        if (type === "cloud") {
          const body = await requestChangelogEndpoint(ctx, "3", normalized);
          return { content: [{ type: "text", text: JSON.stringify(body) }] };
        }
        try {
          const body = await requestChangelogEndpoint(ctx, "2", normalized);
          return { content: [{ type: "text", text: JSON.stringify(body) }] };
        } catch (err) {
          if (err instanceof JiraMcpError && err.code === "JIRA_404") {
            const body = await requestExpandFallback(ctx, normalized);
            return { content: [{ type: "text", text: JSON.stringify(body) }] };
          }
          throw err;
        }
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}
