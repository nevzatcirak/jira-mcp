import type { JiraJson } from "./json.js";

export interface TokenPageMeta {
  isLast: boolean;
  nextPageToken: string | null;
  hasMore: boolean;
}

/**
 * Normalize token-based pagination metadata (Jira Cloud search/jql and the
 * enhanced Cloud issue-list endpoints). Those responses have no
 * total/startAt; they return { issues, nextPageToken, isLast }.
 *
 * Answers 410/404 errors are handled by callers; this only derives the page
 * metadata. A repeated token is treated as the end of pagination so a caller
 * following nextPageToken can never loop forever.
 */
export function tokenPageMeta(payload: JiraJson | null, requestedToken?: string): TokenPageMeta {
  const rawNext =
    typeof payload?.nextPageToken === "string" && payload.nextPageToken.length > 0
      ? payload.nextPageToken
      : null;
  const explicitIsLast =
    typeof payload?.isLast === "boolean" ? payload.isLast : null;
  const repeatedToken =
    requestedToken !== undefined && rawNext !== null && rawNext === requestedToken;
  const hasMore = explicitIsLast !== true && rawNext !== null && !repeatedToken;
  return {
    isLast: !hasMore,
    nextPageToken: hasMore ? rawNext : null,
    hasMore,
  };
}
