import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { toMcpError } from "../util/errors.js";
import type { ToolContext } from "./registry.js";
import { executeTransition } from "./transitionOps.js";

export { matchTransition } from "./transitionOps.js";
export type { TransitionMatch } from "./transitionOps.js";

/**
 * POST transition — Server/DC: api/2 with string comment; Cloud: api/3 with
 * ADF comment (v2 expects strings, v3 accepts ADF). Semantic status transition:
 * resolve `toStatus` against the live workflow (name or target status,
 * case-insensitive) or use an explicit `transitionId`.
 *
 * `fields` carries transition-screen fields (e.g. timetracking on a transition
 * that requires Original Estimate). The set of required fields varies per
 * instance — use jira_list_transitions (requiredFields) to discover them; the
 * payload is passed through with only depth/size limits, no schema validation.
 *
 * After the POST the written values are read back with ONE GET and reported
 * in a `verified` block (status + every field from `fields`).
 */
export function registerJiraTransitionIssue(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_transition_issue",
    {
      title: "Transition Jira issue",
      description:
        "Move an issue through its workflow. Give toStatus (target status or " +
        "transition name, case-insensitive; ambiguous matches are rejected with " +
        "the candidate list) or an explicit transitionId from jira_list_transitions. " +
        "Optionally add a comment with the transition, and `fields` for required " +
        "transition fields (e.g. {\"timetracking\":{\"originalEstimate\":\"3d\"}} — " +
        "see requiredFields in jira_list_transitions). The response 'verified' " +
        "block reports whether the status/fields were actually applied.",
      inputSchema: {
        issueKey: z.string().min(1).describe("Issue key, e.g. 'ABC-123'"),
        toStatus: z
          .string()
          .min(1)
          .optional()
          .describe("Target status or transition name, e.g. 'Done' (case-insensitive)"),
        transitionId: z
          .union([z.string().min(1), z.number().int().min(1)])
          .optional()
          .describe("Explicit transition id from jira_list_transitions"),
        comment: z.string().min(1).optional().describe("Optional comment added with the transition"),
        fields: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Transition fields object sent as {\"fields\": {...}} in the transition " +
              "payload, e.g. {\"timetracking\": {\"originalEstimate\": \"3d\"}}. " +
              "Field set depends on the instance's workflow — see jira_list_transitions requiredFields.",
          ),
      },
    },
    async (args) => {
      try {
        const result = await executeTransition(ctx, args);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}
