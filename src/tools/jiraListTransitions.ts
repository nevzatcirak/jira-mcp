import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { toMcpError } from "../util/errors.js";
import { asRecord, asString } from "../util/json.js";
import type { ToolContext } from "./registry.js";

const MAX_REQUIRED_FIELDS = 50; // bounds the card size per transition

export interface TransitionRequiredField {
  key: string;
  name: string | null;
  required: boolean;
  schema: Record<string, unknown>;
}

/**
 * GET /rest/api/2/issue/{key}/transitions?expand=transitions.fields
 * Prerequisite card for jira_transition_issue: {id, name, toStatus,
 * requiredFields: [{key, name, required, schema}]}. The fields expansion
 * (Server/DC and Cloud both accept `expand=transitions.fields`) reveals
 * transition-screen fields such as a mandatory Original Estimate on an
 * "Active" transition. Works with jira_transition_issue's `fields` parameter.
 */
export function registerJiraListTransitions(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_list_transitions",
    {
      title: "List issue transitions",
      description:
        "List the workflow transitions currently available for an issue (id, name, " +
        "target status, requiredFields). Use before jira_transition_issue — if a " +
        "transition lists requiredFields, pass them via that tool's `fields` " +
        "parameter or the transition fails with HTTP 400.",
      inputSchema: {
        issueKey: z.string().min(1).describe("Issue key, e.g. 'ABC-123'"),
      },
    },
    async (args) => {
      try {
        const payload = asRecord(
          await ctx.client.request(`api/2/issue/${encodeURIComponent(args.issueKey)}/transitions`, {
            query: { expand: "transitions.fields" },
          }),
        );
        const list = Array.isArray(payload?.transitions) ? payload.transitions : [];
        const transitions = list.map((t) => {
          const record = asRecord(t);
          return {
            id: asString(record?.id),
            name: asString(record?.name),
            toStatus: asString(asRecord(record?.to)?.name),
            requiredFields: requiredFields(record),
          };
        });
        const body = { issueKey: args.issueKey, transitions };
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

/** Project a transition's `fields` map (from the transitions.fields expand) into compact cards. */
export function requiredFields(transition: Record<string, unknown> | null): TransitionRequiredField[] {
  const map = asRecord(transition?.fields);
  if (!map) return [];
  return Object.entries(map)
    .slice(0, MAX_REQUIRED_FIELDS)
    .map(([key, raw]) => {
      const field = asRecord(raw);
      const schema = asRecord(field?.schema);
      return {
        key,
        name: asString(field?.name),
        required: field?.required === true,
        schema: {
          type: asString(schema?.type),
          ...(asString(schema?.items) ? { items: asString(schema?.items) } : {}),
          ...(asString(schema?.system) ? { system: asString(schema?.system) } : {}),
          ...(asString(schema?.custom) ? { custom: asString(schema?.custom) } : {}),
        },
      };
    });
}
