import { JiraMcpError } from "../util/errors.js";
import { asRecord, asString } from "../util/json.js";
import type { ToolContext } from "./registry.js";
import { commentBody } from "./writeFields.js";
import { assertFieldsPayloadSize, verifyWrittenFields, type VerifiedField } from "./writeVerify.js";

export interface TransitionMatch {
  id: string;
  name: string;
  toStatus: string;
}

export interface TransitionInput {
  issueKey: string;
  toStatus?: string;
  transitionId?: string | number;
  comment?: string;
  fields?: Record<string, unknown>;
}

export interface TransitionOutcome {
  key: string;
  transitionId: string;
  toStatus: string | null;
  verified?: VerifiedField[];
  verificationError?: string;
}

/**
 * Match a requested status against transition `name` AND `to.name`,
 * case-insensitively. Throws AMBIGUOUS_TRANSITION when several transitions
 * match; returns null when none does.
 */
export function matchTransition(
  transitions: readonly unknown[],
  toStatus: string,
): TransitionMatch | null {
  const needle = toStatus.trim().toLowerCase();
  const matches: TransitionMatch[] = [];
  for (const raw of transitions) {
    const record = asRecord(raw);
    const id = asString(record?.id);
    if (!id) continue;
    const name = asString(record?.name);
    const toStatusName = asString(asRecord(record?.to)?.name);
    if (name?.toLowerCase() === needle || toStatusName?.toLowerCase() === needle) {
      matches.push({ id, name: name ?? "", toStatus: toStatusName ?? name ?? "" });
    }
  }
  if (matches.length > 1) {
    throw new JiraMcpError({
      code: "AMBIGUOUS_TRANSITION",
      message: `Multiple transitions match '${toStatus}': ${matches
        .map((m) => `[${m.id} '${m.name}']`)
        .join(", ")}`,
      hint: "Pick one and re-run with transitionId (see jira_list_transitions).",
    });
  }
  return matches[0] ?? null;
}

async function currentStatus(ctx: ToolContext, issueKey: string): Promise<string> {
  try {
    const payload = asRecord(
      await ctx.client.request(`api/2/issue/${encodeURIComponent(issueKey)}`, {
        query: { fields: "status" },
      }),
    );
    return asString(asRecord(asRecord(payload?.fields)?.status)?.name) ?? "unknown";
  } catch {
    return "unknown";
  }
}

function availableList(transitions: readonly unknown[]): string {
  const parts: string[] = [];
  for (const raw of transitions) {
    const record = asRecord(raw);
    const id = asString(record?.id);
    const name = asString(record?.name);
    if (id && name) parts.push(`[${id} '${name}']`);
  }
  return parts.join(", ");
}

/** Shared validation: at least one of toStatus / transitionId must be present. */
export function assertTransitionSelector(
  toStatus?: string,
  transitionId?: string | number,
): void {
  if (!toStatus && !transitionId) {
    throw new JiraMcpError({
      code: "INVALID_ARGUMENT",
      message: "Either toStatus or transitionId must be provided",
      hint: "Use jira_list_transitions to discover valid transitions and their ids.",
    });
  }
}

/**
 * Shared single-issue transition flow (resolution + POST + write-verify) used
 * by both jira_transition_issue and jira_batch_transition_issues.
 *
 * Server/DC: api/2 with string comment; Cloud: api/3 with ADF comment.
 * `toStatus` is resolved against the live workflow (name or target status,
 * case-insensitive) or an explicit `transitionId` is used. After the POST the
 * written values are read back with ONE GET and reported in `verified`.
 */
export async function executeTransition(
  ctx: ToolContext,
  args: TransitionInput,
): Promise<TransitionOutcome> {
  assertTransitionSelector(args.toStatus, args.transitionId);

  let transitionId: string;
  let matched: TransitionMatch | null = null;
  if (args.toStatus) {
    const payload = asRecord(
      await ctx.client.request(`api/2/issue/${encodeURIComponent(args.issueKey)}/transitions`),
    );
    const list = Array.isArray(payload?.transitions) ? payload.transitions : [];
    const match = matchTransition(list, args.toStatus);
    if (!match) {
      const status = await currentStatus(ctx, args.issueKey);
      const available = availableList(list);
      throw new JiraMcpError({
        code: "TRANSITION_NOT_FOUND",
        message:
          `No transition to '${args.toStatus}' from status '${status}'. ` +
          `Available transitions from '${status}': ${available || "(none)"}`,
        hint: "Use jira_list_transitions for exact names/ids, or check user permissions.",
      });
    }
    matched = match;
    transitionId = match.id;
  } else {
    transitionId = String(args.transitionId);
  }

  const body: Record<string, unknown> = { transition: { id: transitionId } };
  if (args.comment) {
    body.update = { comment: [{ add: { body: await commentBody(ctx, args.comment) } }] };
  }
  let transitionFields: Record<string, unknown> | undefined;
  if (args.fields !== undefined) {
    // Depth/size bound only — the field set is instance-specific, so no
    // schema validation is possible.
    assertFieldsPayloadSize(args.fields);
    transitionFields = args.fields;
    body.fields = args.fields;
  }
  const { type } = await ctx.profile.resolve();
  const apiVersion = type === "cloud" ? "api/3" : "api/2";
  await ctx.client.request(
    `${apiVersion}/issue/${encodeURIComponent(args.issueKey)}/transitions`,
    {
      method: "POST",
      body,
    },
  );
  // Write-verify: one GET covering the status and every transition field.
  const written: Record<string, unknown> = {};
  if (matched) written.status = matched.toStatus;
  if (transitionFields) Object.assign(written, transitionFields);
  const verified = await verifyWrittenFields(ctx, args.issueKey, written);
  const result: TransitionOutcome = {
    key: args.issueKey,
    transitionId,
    toStatus: matched?.toStatus ?? null,
  };
  if ("fields" in verified) {
    result.verified = verified.fields;
  } else {
    result.verificationError = verified.error;
  }
  return result;
}
