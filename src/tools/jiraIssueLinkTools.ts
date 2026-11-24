import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { toMcpError } from "../util/errors.js";
import { asRecord, asString } from "../util/json.js";
import type { ToolContext } from "./registry.js";

/**
 * Issue-link management pair, sibling of jira_link_issues:
 * - jira_list_issue_links: GET /issue/{key}?fields=issuelinks → compact cards
 * - jira_remove_issue_link: DELETE /rest/api/2/issueLink/{linkId} (IRREVERSIBLE)
 */

export interface IssueLinkCard {
  id: string | null;
  type: string | null;
  direction: "inward" | "outward";
  otherIssueKey: string | null;
  otherSummary: string | null;
}

/** GET /rest/api/2/issue/{key}?fields=issuelinks — one request, compact cards. */
export function registerJiraListIssueLinks(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_list_issue_links",
    {
      title: "List issue links",
      description:
        "List the links of an issue as compact cards: {id, type, direction, " +
        "otherIssueKey, otherSummary}. Use jira_remove_issue_link with a link id " +
        "to delete one (with user confirmation).",
      inputSchema: {
        issueKey: z.string().min(1).describe("Issue key, e.g. 'ABC-123'"),
      },
    },
    async (args) => {
      try {
        const payload = asRecord(
          await ctx.client.request(`api/2/issue/${encodeURIComponent(args.issueKey)}`, {
            query: { fields: "issuelinks" },
          }),
        );
        const raw = asRecord(payload?.fields)?.issuelinks;
        const links = Array.isArray(raw) ? raw : [];
        const body = {
          issueKey: args.issueKey,
          links: links.map(projectLinkCard),
          count: links.length,
        };
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

/**
 * DELETE /rest/api/2/issueLink/{linkId} — removes the link relation itself,
 * NOT the issues. There is no undo and no trash.
 */
export function registerJiraRemoveIssueLink(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_remove_issue_link",
    {
      title: "Remove an issue link",
      description:
        "IRREVERSIBLE: permanently deletes an issue link (the link between two " +
        "issues — the issues themselves are kept). There is no undo. Ask the user " +
        "for confirmation before calling this tool.",
      inputSchema: {
        linkId: z.string().min(1).describe("Link id from jira_list_issue_links"),
      },
    },
    async (args) => {
      try {
        await ctx.client.request(`api/2/issueLink/${encodeURIComponent(args.linkId)}`, {
          method: "DELETE",
        });
        const body = {
          linkId: args.linkId,
          deleted: true,
          note: "The issue link was removed permanently. This cannot be undone.",
        };
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

/**
 * One `issuelinks` entry is either {type, inwardIssue} (the linked issue is
 * the inward side) or {type, outwardIssue}. Project to a compact card from
 * THIS issue's perspective.
 */
export function projectLinkCard(raw: unknown): IssueLinkCard {
  const record = asRecord(raw);
  const type = asString(asRecord(record?.type)?.name);
  const inward = asRecord(record?.inwardIssue);
  const outward = asRecord(record?.outwardIssue);
  const side = inward ?? outward;
  return {
    id: asString(record?.id),
    type,
    direction: inward ? "inward" : "outward",
    otherIssueKey: asString(side?.key),
    otherSummary: asString(asRecord(side?.fields)?.summary),
  };
}
