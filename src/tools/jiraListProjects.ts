import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { pageMeta, extractItems, asEnvelope } from "../agile/agileClient.js";
import { JiraMcpError, toMcpError } from "../util/errors.js";
import { asRecord, asString } from "../util/json.js";
import type { ToolContext } from "./registry.js";

/**
 * GET /rest/api/2/project (Server/DC, plain array) vs
 * GET /rest/api/3/project/search (Cloud, paginated) — deployment chosen by
 * the InstanceProfile. Server/DC 8+ uses GET /rest/api/2/project/search
 * (paginated, server-side query); on 404 (older Server) it falls back to the
 * plain /project endpoint with a client-side key/name filter. Cards:
 * {key, name, id, style?/type?}.
 */
export function registerJiraListProjects(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_list_projects",
    {
      title: "List Jira projects",
      description:
        "List projects the user can browse (key, name, id, style). Use to " +
        "discover project keys before creating or searching issues.",
      inputSchema: {
        startAt: z.number().int().min(0).default(0).describe("Pagination offset (Cloud; Server slices locally)"),
        maxResults: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(25)
          .describe("Maximum projects to return (hard cap: 100)"),
        query: z
          .string()
          .min(1)
          .optional()
          .describe("Filter by name/key fragment (server-side on Cloud and Jira Server/DC 8+; client-side fallback on older Server)"),
      },
    },
    async (args) => {
      try {
        const startAt = args.startAt ?? 0;
        const maxResults = args.maxResults ?? 25;
        const { type } = await ctx.profile.resolve();
        let projects: unknown[];
        let meta: { total: number; startAt: number; maxResults: number; hasMore: boolean; nextStartAt: number | null };
        if (type === "cloud") {
          const payload = asEnvelope(
            await ctx.client.request("api/3/project/search", {
              query: {
                startAt,
                maxResults,
                query: args.query,
              },
            }),
          );
          projects = extractItems(payload, ["values"]);
          meta = pageMeta(payload, startAt, maxResults, projects.length);
        } else if (args.query !== undefined) {
          // Server/DC 8+: /project/search paginates and filters server-side.
          try {
            const payload = asEnvelope(
              await ctx.client.request("api/2/project/search", {
                query: {
                  startAt,
                  maxResults,
                  query: args.query,
                },
              }),
            );
            projects = extractItems(payload, ["values"]);
            meta = pageMeta(payload, startAt, maxResults, projects.length);
          } catch (err) {
            if (!isNotFound(err)) throw err;
            // Older Server/DC (no /project/search): plain /project, filter client-side.
            const all = await ctx.client.request<unknown>("api/2/project");
            const list = Array.isArray(all) ? all : [];
            const needle = args.query.toLowerCase();
            const filtered = list.filter((project) => {
              const record = asRecord(project);
              const key = asString(record?.key)?.toLowerCase() ?? "";
              const name = asString(record?.name)?.toLowerCase() ?? "";
              return key.includes(needle) || name.includes(needle);
            });
            projects = filtered.slice(startAt, startAt + maxResults);
            meta = pageMeta({ total: filtered.length }, startAt, maxResults, projects.length);
          }
        } else {
          // Server/DC without query: plain array, no server-side pagination.
          const all = await ctx.client.request<unknown>("api/2/project");
          const list = Array.isArray(all) ? all : [];
          projects = list.slice(startAt, startAt + maxResults);
          meta = pageMeta({ total: list.length }, startAt, maxResults, projects.length);
        }
        const body = { ...meta, projects: projects.map(projectProjectCard) };
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

function isNotFound(err: unknown): boolean {
  return err instanceof JiraMcpError && err.code === "JIRA_404";
}

function projectProjectCard(project: unknown): Record<string, unknown> {
  const record = asRecord(project);
  const style = asString(record?.style);
  const type = asString(record?.projectTypeKey);
  const out: Record<string, unknown> = {
    key: asString(record?.key),
    name: asString(record?.name),
    id: typeof record?.id === "number" ? String(record.id) : asString(record?.id),
  };
  if (style) out.style = style; // Cloud: "classic" | "next-gen"
  else if (record?.simplified === true) out.style = "simplified";
  if (type) out.type = type; // Server/DC: "software" | "business" | ...
  return out;
}
