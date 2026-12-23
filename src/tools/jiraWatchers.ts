import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { toMcpError } from "../util/errors.js";
import { asRecord, asString } from "../util/json.js";
import type { ToolContext } from "./registry.js";
import { resolveUserFieldValue } from "./writeFields.js";

/**
 * Jira watchers ("Monitored By" field) — /rest/api/2/issue/{key}/watchers.
 * - GET    → {watchCount, isWatching, watchers: [user]}
 * - POST   → add: Server/DC body `"username"` (JSON string), Cloud body the
 *            accountId as a plain JSON string (`"5b10..."`) — Jira v2/v3
 *            watcher POST takes a bare string, not `{accountId}`
 * - DELETE → remove, same scheme difference (both via query string)
 * Add/remove return 204 (no body); the fresh watchCount is read back with GET.
 */

interface WatcherRef {
  /** Query-string parameters identifying the watcher, per deployment. */
  query: Record<string, string>;
  /** The resolved identity string (username on Server/DC, accountId on Cloud). */
  identity: string;
}

/**
 * Resolve the watcher identity per deployment:
 * Server/DC keeps the raw username; Cloud uses the accountId directly when
 * the value is accountId-like, otherwise resolves the name via user search.
 */
export async function watcherRef(ctx: ToolContext, username: string): Promise<WatcherRef> {
  const { type } = await ctx.profile.resolve();
  if (type === "server") return { query: { username }, identity: username };
  if (/^accountid:/i.test(username) || !username.includes(":")) {
    // accountId-like or a plain name — resolve names through user search.
    const field = await resolveUserFieldValue(ctx, username);
    const accountId = typeof field.accountId === "string" ? field.accountId : null;
    if (!accountId) {
      return { query: {}, identity: username }; // unreachable on Cloud; POST will surface Jira's own error
    }
    return { query: { accountId }, identity: accountId };
  }
  return { query: { accountId: username }, identity: username };
}

/** Project one watcher user record into the compact card (avatarUrls skipped). */
export function projectWatcherCard(user: unknown): Record<string, unknown> {
  const record = asRecord(user);
  const nonEmpty = (v: unknown): string | null => {
    const s = asString(v);
    return s && s.length > 0 ? s : null;
  };
  return {
    name: nonEmpty(record?.name),
    displayName: nonEmpty(record?.displayName),
    active: record?.active === true,
  };
}

/** Fetch the watcher snapshot of an issue. */
async function fetchWatchers(ctx: ToolContext, issueKey: string): Promise<Record<string, unknown>> {
  return asRecord(
    await ctx.client.request(`api/2/issue/${encodeURIComponent(issueKey)}/watchers`),
  ) ?? {};
}

/** True when the watcher list already contains the given identity. */
export function isWatching(watchers: unknown, identity: string): boolean {
  if (!Array.isArray(watchers)) return false;
  const needle = identity.toLowerCase();
  return watchers.some((w) => {
    const record = asRecord(w);
    return (
      asString(record?.name)?.toLowerCase() === needle ||
      asString(record?.accountId)?.toLowerCase() === needle ||
      asString(record?.displayName)?.toLowerCase() === needle
    );
  });
}

export function registerJiraListWatchers(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_list_watchers",
    {
      title: "List issue watchers",
      description:
        "List the watchers (Monitored By) of an issue: {watchCount, watchers:[{name, " +
        "displayName, active}]}. Use to see who is following a task.",
      inputSchema: {
        issueKey: z.string().min(1).describe("Issue key, e.g. 'ABC-123'"),
      },
    },
    async (args) => {
      try {
        const payload = await fetchWatchers(ctx, args.issueKey);
        const body = {
          watchCount: typeof payload.watchCount === "number" ? payload.watchCount : Array.isArray(payload.watchers) ? payload.watchers.length : 0,
          watchers: Array.isArray(payload.watchers) ? payload.watchers.map(projectWatcherCard) : [],
        };
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

export function registerJiraAddWatcher(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_add_watcher",
    {
      title: "Add issue watcher",
      description:
        "Add a user as watcher (Monitored By) to an issue: username on Server/DC, " +
        "accountId or name on Cloud (names are resolved via user search).",
      inputSchema: {
        issueKey: z.string().min(1).describe("Issue key, e.g. 'ABC-123'"),
        username: z
          .string()
          .min(1)
          .describe("Username (Server/DC) or accountId / user name (Cloud)"),
      },
    },
    async (args) => {
      try {
        const ref = await watcherRef(ctx, args.username);
        const before = await fetchWatchers(ctx, args.issueKey);
        if (isWatching(before.watchers, ref.identity)) {
          const body = {
            key: args.issueKey,
            watcher: args.username,
            alreadyWatching: true,
            watchCount: before.watchCount ?? null,
          };
          return { content: [{ type: "text", text: JSON.stringify(body) }] };
        }
        // Server/DC expects the username as a JSON string body (e.g. "jdoe");
        // Cloud expects the accountId as a JSON string body too ("5b10...").
        // The client JSON.stringifies, so passing the raw string is correct.
        // A ?username= query param is NOT honoured by Jira Server on POST.
        const isCloudRef = "accountId" in ref.query;
        await ctx.client.request(`api/2/issue/${encodeURIComponent(args.issueKey)}/watchers`, {
          method: "POST",
          body: isCloudRef ? ref.identity : args.username,
        });
        const after = await fetchWatchers(ctx, args.issueKey);
        const body = {
          key: args.issueKey,
          watcher: args.username,
          // Verify the POST actually took effect (Jira can 204 without adding).
          added: isWatching(after.watchers, ref.identity),
          watchCount: after.watchCount ?? null,
        };
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

export function registerJiraRemoveWatcher(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_remove_watcher",
    {
      title: "Remove issue watcher",
      description:
        "Remove a user from an issue's watchers (Monitored By): username on " +
        "Server/DC, accountId or name on Cloud.",
      inputSchema: {
        issueKey: z.string().min(1).describe("Issue key, e.g. 'ABC-123'"),
        username: z
          .string()
          .min(1)
          .describe("Username (Server/DC) or accountId / user name (Cloud)"),
      },
    },
    async (args) => {
      try {
        const ref = await watcherRef(ctx, args.username);
        const before = await fetchWatchers(ctx, args.issueKey);
        if (!isWatching(before.watchers, ref.identity)) {
          const body = {
            key: args.issueKey,
            watcher: args.username,
            notWatching: true,
            watchCount: before.watchCount ?? null,
          };
          return { content: [{ type: "text", text: JSON.stringify(body) }] };
        }
        await ctx.client.request(`api/2/issue/${encodeURIComponent(args.issueKey)}/watchers`, {
          method: "DELETE",
          query: ref.query,
        });
        const after = await fetchWatchers(ctx, args.issueKey);
        const body = {
          key: args.issueKey,
          watcher: args.username,
          // Verify the DELETE actually took effect.
          removed: !isWatching(after.watchers, ref.identity),
          watchCount: after.watchCount ?? null,
        };
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}
