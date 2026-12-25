import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { truncateText } from "../projection/issueDetail.js";
import { JiraMcpError, toErrorBody, toMcpError } from "../util/errors.js";
import { asRecord, asString } from "../util/json.js";
import type { ToolContext } from "./registry.js";
import { assertTransitionSelector, executeTransition } from "./transitionOps.js";
import { assertFieldsPayloadSize } from "./writeVerify.js";

const MAX_BATCH_ISSUES = 50;
const MAX_BATCH_OUTPUT_BYTES = 24 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 300;
const MAX_NOTE_CHARS = 200;
const MAX_DETAILS_CHARS = 300;

interface BatchError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

interface BatchResultItem {
  issueKey: string;
  ok: boolean;
  status?: string | null;
  verified?: unknown[];
  verificationError?: string;
  error?: BatchError;
}

interface BatchResponse {
  total: number;
  succeeded: number;
  failed: number;
  results: BatchResultItem[];
}

function toResultError(err: unknown): BatchError {
  const body = toErrorBody(err);
  const error: BatchError = { code: body.code, message: body.message };
  const details: Record<string, unknown> = {};
  if (body.hint !== undefined) details.hint = body.hint;
  if (body.jiraErrors !== undefined) details.jiraErrors = body.jiraErrors;
  if (Object.keys(details).length > 0) error.details = details;
  return error;
}

function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/**
 * Keep the batch response near 24 KiB: when the full response is over budget,
 * compact `verified` entries to their summary ({key, applied, note?}) and
 * shorten error/verification messages. Level 2 drops notes/details entirely.
 */
function compactResponse(response: BatchResponse, level: 1 | 2): BatchResponse {
  const messageLimit = level === 1 ? MAX_ERROR_MESSAGE_CHARS : 120;
  return {
    ...response,
    results: response.results.map((item) => {
      const next: BatchResultItem = { issueKey: item.issueKey, ok: item.ok };
      if ("status" in item) next.status = item.status;
      if (item.ok) {
        if (item.verified !== undefined) {
          next.verified = item.verified.map((entry) => {
            const record = asRecord(entry) ?? {};
            const summary: Record<string, unknown> = {
              key: asString(record.key) ?? "",
              applied: record.applied === true,
            };
            if (level === 1) {
              const note = asString(record.note);
              if (note !== null) summary.note = truncateText(note, MAX_NOTE_CHARS).text;
            }
            return summary;
          });
        }
        if (item.verificationError !== undefined) {
          next.verificationError = truncateText(item.verificationError, messageLimit).text;
        }
      } else if (item.error !== undefined) {
        const error: BatchError = {
          code: item.error.code,
          message: truncateText(item.error.message, messageLimit).text,
        };
        if (level === 1 && item.error.details !== undefined) {
          const detailsText = JSON.stringify(item.error.details);
          error.details =
            detailsText.length <= MAX_DETAILS_CHARS
              ? item.error.details
              : { truncated: true, summary: truncateText(detailsText, MAX_DETAILS_CHARS).text };
        }
        next.error = error;
      }
      return next;
    }),
  };
}

function fitBatchOutput(response: BatchResponse): BatchResponse {
  if (byteLength(response) <= MAX_BATCH_OUTPUT_BYTES) return response;
  const level1 = compactResponse(response, 1);
  if (byteLength(level1) <= MAX_BATCH_OUTPUT_BYTES) return level1;
  return compactResponse(response, 2);
}

/**
 * WRITE tool: transition up to 50 issues one by one using the same
 * resolution/POST/write-verify flow as jira_transition_issue. One issue's
 * failure is recorded in its result and never stops the remaining issues.
 */
export function registerJiraBatchTransitionIssues(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_batch_transition_issues",
    {
      title: "Batch transition Jira issues",
      description:
        "WRITE: move up to 50 issues through their workflow in one call, sequentially. " +
        "Run jira_list_transitions on a sample issue first to discover valid transition names/ids " +
        "and requiredFields. Uses the same toStatus resolution (case-insensitive; ambiguous matches " +
        "fail for that issue with the candidate list), optional transitionId, comment (added once per " +
        "issue) and fields payload as jira_transition_issue, and keeps the same per-issue verified " +
        "block. Duplicate issueKeys are removed. One issue's failure does not stop the others. " +
        "Returns {total, succeeded, failed, results: [{issueKey, ok, status?, verified?, error?}]}.",
      inputSchema: {
        issueKeys: z
          .array(z.string().min(1))
          .min(1)
          .max(MAX_BATCH_ISSUES)
          .describe("Issue keys to transition (1-50; duplicates are removed, order preserved)"),
        toStatus: z
          .string()
          .min(1)
          .optional()
          .describe("Target status or transition name, e.g. 'Done' (case-insensitive)"),
        transitionId: z
          .union([z.string().min(1), z.number().int().min(1)])
          .optional()
          .describe("Explicit transition id from jira_list_transitions"),
        comment: z
          .string()
          .min(1)
          .optional()
          .describe("Optional comment added once to each transitioned issue"),
        fields: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Transition fields object sent as {\"fields\": {...}} for every issue, e.g. " +
              "{\"timetracking\": {\"originalEstimate\": \"3d\"}}. Field set depends on the " +
              "instance's workflow — see jira_list_transitions requiredFields.",
          ),
      },
    },
    async (args) => {
      try {
        assertTransitionSelector(args.toStatus, args.transitionId);
        if (args.issueKeys.length === 0) {
          throw new JiraMcpError({
            code: "INVALID_ARGUMENT",
            message: "issueKeys must contain at least 1 issue key",
            hint: "Pass between 1 and 50 issue keys.",
          });
        }
        if (args.issueKeys.length > MAX_BATCH_ISSUES) {
          throw new JiraMcpError({
            code: "INVALID_ARGUMENT",
            message: `issueKeys supports at most ${MAX_BATCH_ISSUES} issue keys per call`,
            hint: "Split the work into batches of 50 or fewer issues.",
          });
        }
        if (args.fields !== undefined) {
          assertFieldsPayloadSize(args.fields);
        }

        const issueKeys = Array.from(new Set(args.issueKeys));
        const results: BatchResultItem[] = [];
        let succeeded = 0;
        let failed = 0;
        for (const issueKey of issueKeys) {
          try {
            const outcome = await executeTransition(ctx, {
              issueKey,
              toStatus: args.toStatus,
              transitionId: args.transitionId,
              comment: args.comment,
              fields: args.fields,
            });
            const item: BatchResultItem = {
              issueKey,
              ok: true,
              status: outcome.toStatus,
            };
            if (outcome.verified !== undefined) item.verified = outcome.verified;
            if (outcome.verificationError !== undefined) {
              item.verificationError = outcome.verificationError;
            }
            results.push(item);
            succeeded += 1;
          } catch (err) {
            results.push({ issueKey, ok: false, error: toResultError(err) });
            failed += 1;
          }
        }

        const response = fitBatchOutput({
          total: issueKeys.length,
          succeeded,
          failed,
          results,
        });
        return { content: [{ type: "text", text: JSON.stringify(response) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}
