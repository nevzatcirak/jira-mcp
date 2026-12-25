import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { truncateText } from "../projection/issueDetail.js";
import { toMcpError } from "../util/errors.js";
import { asRecord, asString } from "../util/json.js";
import type { ToolContext } from "./registry.js";
import { remoteLinkApiVersion, remoteLinkPath } from "./remoteLinkPaths.js";

const REMOTE_LINK_VALUE_MAX_CHARS = 200;

export interface RemoteLinkCard {
  id: string | null;
  title?: string;
  url?: string;
  globalId?: string;
  relationship?: string;
  application?: string;
}

function truncatedString(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return truncateText(value, REMOTE_LINK_VALUE_MAX_CHARS).text;
}

function applicationValue(value: unknown): string | undefined {
  if (typeof value === "string") return truncatedString(value);
  const record = asRecord(value);
  if (!record) return undefined;
  return truncatedString(record.name) ?? truncatedString(record.type);
}

/** Flatten Jira's remote link object, falling back from title to url. */
export function projectRemoteLink(raw: unknown): RemoteLinkCard {
  const record = asRecord(raw) ?? {};
  const object = asRecord(record.object) ?? {};
  const url = truncatedString(object.url);
  const title = truncatedString(object.title) ?? url;
  const rawId = record.id;
  const id =
    asString(rawId) ?? (typeof rawId === "number" ? String(rawId) : null);
  const card: RemoteLinkCard = { id };
  if (title !== undefined) card.title = title;
  if (url !== undefined) card.url = url;
  const globalId = truncatedString(record.globalId);
  if (globalId !== undefined) card.globalId = globalId;
  const relationship = truncatedString(record.relationship);
  if (relationship !== undefined) card.relationship = relationship;
  const application = applicationValue(record.application);
  if (application !== undefined) card.application = application;
  return card;
}

/**
 * GET /rest/api/{3|2}/issue/{key}/remotelink — read-only list of remote links.
 */
export function registerJiraListRemoteLinks(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_list_remote_links",
    {
      title: "List remote links",
      description:
        "List remote links (external URLs) attached to an issue. Returns " +
        "{issueKey, count, links: [{id, title?, url?, globalId?, relationship?, application?}]}. " +
        "Jira's object.url/object.title are flattened; a missing title falls back to the url; " +
        "title/url values are truncated to 200 chars. An issue with no links returns count: 0.",
      inputSchema: {
        issueKey: z.string().min(1).describe("Issue key, e.g. 'ABC-123'"),
      },
    },
    async (args) => {
      try {
        const { type } = await ctx.profile.resolve();
        const payload = await ctx.client.request(
          remoteLinkPath(remoteLinkApiVersion(type), args.issueKey),
        );
        const rawLinks = Array.isArray(payload) ? payload : [];
        const links = rawLinks.map(projectRemoteLink);
        const body = { issueKey: args.issueKey, count: links.length, links };
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

/**
 * DELETE /rest/api/{3|2}/issue/{key}/remotelink/{linkId} — IRREVERSIBLE.
 */
export function registerJiraRemoveRemoteLink(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_remove_remote_link",
    {
      title: "Remove a remote link",
      description:
        "IRREVERSIBLE: permanently deletes a remote link from an issue. There is no undo — " +
        "ask the user for confirmation before calling.",
      inputSchema: {
        issueKey: z.string().min(1).describe("Issue key, e.g. 'ABC-123'"),
        linkId: z
          .union([z.string().min(1), z.number().int().min(1)])
          .describe("Remote link id (string or number, from jira_list_remote_links)"),
      },
    },
    async (args) => {
      try {
        const { type } = await ctx.profile.resolve();
        const linkId = String(args.linkId);
        await ctx.client.request(
          remoteLinkPath(remoteLinkApiVersion(type), args.issueKey, linkId),
          { method: "DELETE" },
        );
        const body = { removed: true, issueKey: args.issueKey, linkId };
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}
