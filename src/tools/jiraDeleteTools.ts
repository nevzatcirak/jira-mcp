import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { toMcpError } from "../util/errors.js";
import type { ToolContext } from "./registry.js";

/**
 * Delete family (v1.3.0). All three DELETEs return 204 with no body on
 * success and are IRREVERSIBLE — there is no trash and no undo. Every tool
 * description says so explicitly; the calling agent must obtain user
 * confirmation before invoking them.
 */

const IRREVERSIBLE_NOTE =
  "Deleted permanently. This cannot be undone — ask the user for confirmation before calling.";

export function registerJiraDeleteWorklog(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_delete_worklog",
    {
      title: "Delete a worklog entry",
      description:
        "IRREVERSIBLE: permanently deletes a worklog (logged time) from an issue. " +
        "There is no undo — ask the user for confirmation before calling.",
      inputSchema: {
        issueKey: z.string().min(1).describe("Issue key, e.g. 'ABC-123'"),
        worklogId: z.string().min(1).describe("Worklog id (from jira_list_worklogs)"),
      },
    },
    async (args) => {
      try {
        await ctx.client.request(
          `api/2/issue/${encodeURIComponent(args.issueKey)}/worklog/${encodeURIComponent(args.worklogId)}`,
          { method: "DELETE" },
        );
        return {
          content: [{ type: "text", text: JSON.stringify({ issueKey: args.issueKey, worklogId: args.worklogId, deleted: true, note: IRREVERSIBLE_NOTE }) }],
        };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

export function registerJiraDeleteComment(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_delete_comment",
    {
      title: "Delete a comment",
      description:
        "IRREVERSIBLE: permanently deletes a comment from an issue. There is no " +
        "undo — ask the user for confirmation before calling.",
      inputSchema: {
        issueKey: z.string().min(1).describe("Issue key, e.g. 'ABC-123'"),
        commentId: z.string().min(1).describe("Comment id"),
      },
    },
    async (args) => {
      try {
        await ctx.client.request(
          `api/2/issue/${encodeURIComponent(args.issueKey)}/comment/${encodeURIComponent(args.commentId)}`,
          { method: "DELETE" },
        );
        return {
          content: [{ type: "text", text: JSON.stringify({ issueKey: args.issueKey, commentId: args.commentId, deleted: true, note: IRREVERSIBLE_NOTE }) }],
        };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

export function registerJiraDeleteAttachment(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_delete_attachment",
    {
      title: "Delete an attachment",
      description:
        "IRREVERSIBLE: permanently deletes an attachment (by attachment id, from " +
        "jira_get_issue). There is no undo — ask the user for confirmation before calling.",
      inputSchema: {
        attachmentId: z.string().min(1).describe("Attachment id"),
      },
    },
    async (args) => {
      try {
        await ctx.client.request(`api/2/attachment/${encodeURIComponent(args.attachmentId)}`, {
          method: "DELETE",
        });
        return {
          content: [{ type: "text", text: JSON.stringify({ attachmentId: args.attachmentId, deleted: true, note: IRREVERSIBLE_NOTE }) }],
        };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}
