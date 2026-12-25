import type { AgileApiBase, InstanceProfile } from "../client/InstanceProfile.js";
import type { RestClient, RequestOptions } from "../client/RestClient.js";
import { JiraMcpError } from "../util/errors.js";
import { asRecord, type JiraJson } from "../util/json.js";
import { tokenPageMeta, type TokenPageMeta } from "../util/pagination.js";

const DEFAULT_AGILE_BASE: AgileApiBase = "agile/1.0";

/**
 * Central Cloud issue-list routing point (Atlassian CHANGE 3193): on Jira
 * Cloud the legacy Agile issue-list GET endpoints are deprecated and are
 * replaced by the enhanced /rest/software/1.0 counterparts (token pagination,
 * retirement 30 January 2027). Server/DC keeps /rest/agile/1.0 (+ greenhopper
 * fallback). This is the only production place that names the enhanced base.
 */
export const ENHANCED_ISSUE_LIST_BASE = "software/1.0";

/** Logical Agile issue-list GET reads that have an enhanced Cloud endpoint. */
export type IssueListRoute =
  | { endpoint: "boardBacklog"; boardId: number }
  | { endpoint: "boardIssues"; boardId: number }
  | { endpoint: "boardSprintIssues"; boardId: number; sprintId: number };

export interface IssueListPageArgs {
  startAt: number;
  maxResults: number;
  fields: string;
  jql?: string;
  nextPageToken?: string;
}

export type IssueListPageMeta =
  | {
      total: number;
      startAt: number;
      maxResults: number;
      hasMore: boolean;
      nextStartAt: number | null;
    }
  | TokenPageMeta;

export interface IssueListPage {
  issues: unknown[];
  meta: IssueListPageMeta;
}

/**
 * Map a logical issue-list read to its sub-path. The sub-path is the same for
 * the legacy Agile and enhanced Software bases; only the base differs:
 *   board/{id}/backlog                    -> /rest/software/1.0/board/{id}/backlog
 *   board/{id}/issue                      -> /rest/software/1.0/board/{id}/issue
 *   board/{id}/sprint/{sprintId}/issue    -> /rest/software/1.0/board/{id}/sprint/{sprintId}/issue
 */
export function issueListSubPath(route: IssueListRoute): string {
  const board = encodeURIComponent(String(route.boardId));
  switch (route.endpoint) {
    case "boardBacklog":
      return `board/${board}/backlog`;
    case "boardIssues":
      return `board/${board}/issue`;
    case "boardSprintIssues":
      return `board/${board}/sprint/${encodeURIComponent(String(route.sprintId))}/issue`;
  }
}

/**
 * Thin wrapper around RestClient for the Jira Agile REST API
 * (/rest/agile/1.0/...). Some older Jira versions only answer under
 * /rest/greenhopper/1.0 — on a 404 we retry once against greenhopper with the
 * same sub-path and remember the working base on the instance profile.
 */
export class AgileClient {
  constructor(
    private readonly client: RestClient,
    private readonly profile: InstanceProfile,
  ) {}

  async request<T = unknown>(subPath: string, options: RequestOptions = {}): Promise<T> {
    const base = this.profile.cachedAgileApiBase ?? DEFAULT_AGILE_BASE;
    try {
      return await this.client.request<T>(`${base}/${subPath}`, options);
    } catch (err) {
      if (base !== DEFAULT_AGILE_BASE || !isNotFound(err)) throw err;
      // One-shot fallback: agile/1.0 -> greenhopper/1.0, cached on success.
      const result = await this.client.request<T>(`greenhopper/1.0/${subPath}`, options);
      this.profile.cacheAgileApiBase("greenhopper/1.0");
      return result;
    }
  }

  /**
   * Read an issue-list page, choosing the endpoint per deployment type:
   * - Cloud: enhanced /rest/software/1.0/... with nextPageToken pagination.
   *   No fallback to the legacy Agile path (it retires 30 January 2027 and a
   *   silent fallback would hide a Cloud/Server misdetection).
   * - Server/DC: unchanged /rest/agile/1.0/... (greenhopper fallback) with
   *   startAt/maxResults pagination.
   */
  async requestIssueListPage(
    route: IssueListRoute,
    args: IssueListPageArgs,
  ): Promise<IssueListPage> {
    const { type } = await this.profile.resolve();
    const subPath = issueListSubPath(route);

    let raw: unknown;
    if (type === "cloud") {
      const path = `${ENHANCED_ISSUE_LIST_BASE}/${subPath}`;
      try {
        raw = await this.client.request(path, {
          query: {
            maxResults: args.maxResults,
            jql: args.jql,
            fields: args.fields,
            nextPageToken: args.nextPageToken,
          },
        });
      } catch (err) {
        if (err instanceof JiraMcpError && (err.code === "JIRA_404" || err.code === "JIRA_410")) {
          throw enhancedIssueListError(err, path);
        }
        throw err;
      }
    } else {
      raw = await this.request(subPath, {
        query: {
          startAt: args.startAt,
          maxResults: args.maxResults,
          jql: args.jql,
          fields: args.fields,
        },
      });
    }

    const payload = asEnvelope(raw);
    const issues = extractItems(payload, ["issues", "values"]);
    if (type === "cloud") {
      return { issues, meta: tokenPageMeta(payload, args.nextPageToken) };
    }
    return {
      issues,
      meta: pageMeta(payload, args.startAt, args.maxResults, issues.length),
    };
  }
}

function enhancedIssueListError(err: JiraMcpError, path: string): JiraMcpError {
  const fullPath = `/rest/${path}`;
  return new JiraMcpError({
    code: err.code,
    message:
      `${err.message} (deployment type: cloud; enhanced issue-list endpoint: ${fullPath})`,
    hint:
      `Jira Cloud issue-list reads use the enhanced ${fullPath} endpoint ` +
      "(Atlassian CHANGE 3193; legacy /rest/agile/1.0 issue-list endpoints retire on " +
      "30 January 2027). Check that the instance is Cloud (JIRA_INSTANCE_TYPE=cloud or auto) " +
      "and that the board/sprint id exists; no fallback to the legacy Agile path was attempted.",
    jiraErrors: err.body.jiraErrors,
  });
}

function isNotFound(err: unknown): boolean {
  return err instanceof JiraMcpError && err.code === "JIRA_404";
}

/**
 * Standard pagination metadata derived from an Agile API envelope.
 * `isLast` is not reliably present (especially on issue endpoints), so
 * hasMore is computed from total when available.
 */
export function pageMeta(
  payload: JiraJson | null,
  fallbackStartAt: number,
  fallbackMaxResults: number,
  returnedCount: number,
): { total: number; startAt: number; maxResults: number; hasMore: boolean; nextStartAt: number | null } {
  const total = typeof payload?.total === "number" ? payload.total : returnedCount;
  const startAt = typeof payload?.startAt === "number" ? payload.startAt : fallbackStartAt;
  const maxResults =
    typeof payload?.maxResults === "number" ? payload.maxResults : fallbackMaxResults;
  const hasMore = startAt + returnedCount < total;
  return { total, startAt, maxResults, hasMore, nextStartAt: hasMore ? startAt + returnedCount : null };
}

/**
 * Extract the item array from an Agile API envelope. Board/sprint lists use
 * `values`, issue endpoints use `issues`; both are probed for robustness.
 */
export function extractItems(payload: JiraJson | null, keys: string[]): unknown[] {
  for (const key of keys) {
    const items = payload?.[key];
    if (Array.isArray(items)) return items;
  }
  return [];
}

/** Parse an Agile envelope into a JiraJson-or-null without throwing. */
export function asEnvelope(payload: unknown): JiraJson | null {
  return asRecord(payload);
}
