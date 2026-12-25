import type { ToolContext } from "./registry.js";
import { JiraMcpError } from "../util/errors.js";
import { asRecord, asString } from "../util/json.js";

/**
 * Write-verify pattern (v1.3.0): after a write (update / transition), a single
 * GET /rest/api/2/issue/{key}?fields=<written keys> reads the fields back and
 * reports, per written field, whether Jira actually applied it.
 *
 * Jira can answer a write with 2xx yet silently drop a field (workflow/field
 * configuration, screen differences, permission schemes...). The classic
 * symptom is "the API said 204 but the parent is still null" — this module
 * turns that into an explicit `applied: false` entry in the tool response.
 *
 * Cost: exactly ONE extra GET, only on calls that performed a write.
 */

/** Hard bounds for the free-form transition `fields` object (workflow field
 * sets vary per instance, so no schema validation — only depth/size limits). */
const MAX_FIELDS_DEPTH = 8;
const MAX_FIELDS_JSON_CHARS = 32_768;
const MAX_TOP_LEVEL_KEYS = 100;

export interface VerifiedField {
  key: string;
  requested: unknown;
  applied: boolean;
  note?: string;
}

/** Verdict returned to the tool handler; attached to the response as `verified`. */
export type Verification =
  | { fields: VerifiedField[] }
  | { error: string };

/** Reject a free-form fields payload that is too deep or too large. */
export function assertFieldsPayloadSize(fields: unknown): void {
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) {
    throw new JiraMcpError({
      code: "INVALID_ARGUMENT",
      message: "fields must be a JSON object keyed by field id/name",
      hint: 'Example: {"timetracking": {"originalEstimate": "3d"}}',
    });
  }
  const keys = Object.keys(fields as Record<string, unknown>);
  if (keys.length > MAX_TOP_LEVEL_KEYS) {
    throw new JiraMcpError({
      code: "INVALID_ARGUMENT",
      message: `fields has ${keys.length} top-level keys (max ${MAX_TOP_LEVEL_KEYS})`,
    });
  }
  let json: string;
  try {
    json = JSON.stringify(fields) ?? "";
  } catch {
    throw new JiraMcpError({
      code: "INVALID_ARGUMENT",
      message: "fields is not JSON-serializable",
    });
  }
  if (json.length > MAX_FIELDS_JSON_CHARS) {
    throw new JiraMcpError({
      code: "INVALID_ARGUMENT",
      message: `fields payload is ${json.length} characters (max ${MAX_FIELDS_JSON_CHARS})`,
      hint: "Send fewer/smaller fields; large rich content does not belong in a transition payload.",
    });
  }
  if (jsonDepth(fields) > MAX_FIELDS_DEPTH) {
    throw new JiraMcpError({
      code: "INVALID_ARGUMENT",
      message: `fields payload is nested deeper than ${MAX_FIELDS_DEPTH} levels`,
    });
  }
}

function jsonDepth(value: unknown, depth = 1): number {
  if (depth > MAX_FIELDS_DEPTH + 1) return depth; // early exit
  if (Array.isArray(value)) {
    let max = depth;
    for (const item of value) max = Math.max(max, jsonDepth(item, depth + 1));
    return max;
  }
  if (value !== null && typeof value === "object") {
    let max = depth;
    for (const item of Object.values(value as Record<string, unknown>)) {
      max = Math.max(max, jsonDepth(item, depth + 1));
    }
    return max;
  }
  return depth;
}

/* ------------------------------------------------------------------ */
/* Comparable "cards": {requested shape} vs {what Jira read back}      */
/* ------------------------------------------------------------------ */

/** Normalize a value we SENT into a comparable primitive/set shape. */
function requestedCard(key: string, value: unknown): unknown {
  const record = asRecord(value);
  switch (key) {
    case "issuetype":
    case "priority":
      return record?.name ?? value;
    case "assignee": {
      if (record?.accountId !== undefined) return { accountId: record.accountId };
      if (record?.name !== undefined) return { name: record.name };
      return value;
    }
    case "parent":
      return record?.key ?? value;
    case "components":
    case "fixVersions":
      return nameSet(Array.isArray(value) ? value : []);
    case "labels":
      return labelSet(Array.isArray(value) ? value : []);
    case "timetracking": {
      const out: Record<string, unknown> = {};
      if (record?.originalEstimate !== undefined) out.originalEstimate = record.originalEstimate;
      if (record?.remainingEstimate !== undefined) out.remainingEstimate = record.remainingEstimate;
      return out;
    }
    default:
      return value;
  }
}

/** Extract the same comparable shape from the issue's `fields` map. */
function actualCard(key: string, raw: unknown): unknown {
  const record = asRecord(raw);
  switch (key) {
    case "issuetype":
    case "priority":
      return record?.name ?? null;
    case "assignee": {
      if (record === null) return { name: null };
      if (record?.accountId !== undefined) return { accountId: record.accountId };
      if (record?.name !== undefined) return { name: record.name };
      return { name: null };
    }
    case "parent":
      return record?.key ?? null;
    case "components":
    case "fixVersions":
      return nameSet(Array.isArray(raw) ? raw : []);
    case "labels":
      return labelSet(Array.isArray(raw) ? raw : []);
    case "timetracking": {
      const out: Record<string, unknown> = {};
      if (record?.originalEstimate !== undefined) out.originalEstimate = record.originalEstimate;
      if (record?.remainingEstimate !== undefined) out.remainingEstimate = record.remainingEstimate;
      return out;
    }
    default:
      return raw;
  }
}

function nameSet(items: unknown[]): string[] {
  return items
    .map((item) => asString(asRecord(item)?.name) ?? asString(item))
    .filter((name): name is string => name !== null)
    .sort();
}

function labelSet(items: unknown[]): string[] {
  return items
    .map((item) => asString(item))
    .filter((label): label is string => label !== null)
    .sort();
}

/** Fields that have a dedicated card comparison above. */
const CARD_COMPARED_KEYS = new Set([
  "issuetype",
  "priority",
  "assignee",
  "parent",
  "components",
  "fixVersions",
  "labels",
  "timetracking",
]);

const IDENTIFIER_KEYS = ["key", "id", "value", "name", "accountId", "displayName"];

function isPrimitive(value: unknown): boolean {
  const type = typeof value;
  return type === "string" || type === "number" || type === "boolean";
}

function scalarMatches(value: unknown, target: unknown): boolean {
  if (value === target) return true;
  if (isPrimitive(value) && isPrimitive(target)) {
    return String(value) === String(target);
  }
  return false;
}

/**
 * Compare raw/custom field values. Primitives compare directly; objects are
 * normalized (partial compare for objects, identifier extraction for
 * object-vs-scalar, e.g. Epic Link accepting "ABC-1" and reading back
 * {id, key}). This never throws: an undecidable value reports applied=false.
 */
function comparableEqual(requested: unknown, actual: unknown): boolean {
  if (requested === actual) return true;
  if (requested === null || requested === undefined || actual === null || actual === undefined) {
    return false;
  }
  if (Array.isArray(requested) && Array.isArray(actual)) {
    return (
      requested.length === actual.length &&
      requested.every((value, index) => comparableEqual(value, actual[index]))
    );
  }
  if (Array.isArray(requested)) {
    return requested.length === 1 && comparableEqual(requested[0], actual);
  }
  if (Array.isArray(actual)) {
    return actual.length === 1 && comparableEqual(requested, actual[0]);
  }
  const reqRecord = asRecord(requested);
  const actRecord = asRecord(actual);
  if (reqRecord && actRecord) {
    return Object.entries(reqRecord).every(([sub, value]) =>
      comparableEqual(value, actRecord[sub]),
    );
  }
  if (reqRecord && isPrimitive(actual)) {
    return IDENTIFIER_KEYS.some((ident) => scalarMatches(reqRecord[ident], actual));
  }
  if (actRecord && isPrimitive(requested)) {
    return IDENTIFIER_KEYS.some((ident) => scalarMatches(actRecord[ident], requested));
  }
  return false;
}

/** Set-aware / partial-aware equality for the card shapes above. */
export function fieldApplied(key: string, requested: unknown, actual: unknown): boolean {
  const req = requestedCard(key, requested);
  const act = actualCard(key, actual);
  if (!CARD_COMPARED_KEYS.has(key)) {
    return comparableEqual(req, act);
  }
  if (Array.isArray(req) && Array.isArray(act)) {
    return req.length === act.length && req.every((v, i) => v === act[i]);
  }
  if (req !== null && typeof req === "object" && act !== null && typeof act === "object") {
    const reqRecord = req as Record<string, unknown>;
    const actRecord = act as Record<string, unknown>;
    // Partial compare: every requested sub-key must be present and equal
    // (e.g. timetracking.originalEstimate when only that was sent).
    return Object.entries(reqRecord).every(([sub, value]) => {
      if (Array.isArray(value) && Array.isArray(actRecord[sub])) {
        const other = actRecord[sub] as unknown[];
        return value.length === other.length && value.every((v, i) => v === other[i]);
      }
      return actRecord[sub] === value;
    });
  }
  return req === act;
}

/** Missing-field note helpers for the human-readable report. */
function rejectionNote(key: string, actual: unknown): string {
  const record = actualCard(key, actual === undefined ? null : { [key]: actual });
  switch (key) {
    case "parent":
      return "parent is null on the issue — Jira accepted the write but did not apply it (check project hierarchy/support)";
    case "timetracking":
      return `timetracking read back as ${JSON.stringify(record)} — the estimate change was not applied (check time-tracking settings)`;
    default:
      return "Jira accepted the write but the field does not reflect the requested value";
  }
}

/* ------------------------------------------------------------------ */
/* Public API: verify after a write with ONE GET                       */
/* ------------------------------------------------------------------ */

/**
 * GET /rest/api/2/issue/{key}?fields=<keys> — returns a `verified` block for
 * every requested field. Never throws: if the verification GET itself fails,
 * the response reports `{error}` instead of failing the (successful) write.
 * For the transition status check pass the extra entry `status` -> expected
 * status name (case-insensitive compare).
 */
export async function verifyWrittenFields(
  ctx: ToolContext,
  issueKey: string,
  written: Record<string, unknown>,
): Promise<Verification> {
  const keys = Object.keys(written);
  if (keys.length === 0) return { fields: [] };
  try {
    const payload = asRecord(
      await ctx.client.request(`api/2/issue/${encodeURIComponent(issueKey)}`, {
        query: { fields: keys.join(",") },
      }),
    );
    const fields = asRecord(payload?.fields);
    const out: VerifiedField[] = keys.map((key) => {
      const requested = written[key];
      if (key === "status") {
        // Special entry used by jira_transition_issue: compare status names
        // case-insensitively.
        const expected = String(requested);
        const actual = asString(asRecord(fields?.status)?.name);
        const applied = actual !== null && actual.toLowerCase() === expected.trim().toLowerCase();
        return {
          key: "status",
          requested: expected,
          applied,
          ...(applied ? {} : { note: `status read back as '${actual ?? "unknown"}'` }),
        };
      }
      const actual = fields === null ? undefined : fields[key];
      const applied = fieldApplied(key, requested, actual);
      return {
        key,
        requested: requestedCard(key, requested),
        applied,
        ...(applied ? {} : { note: rejectionNote(key, actual) }),
      };
    });
    return { fields: out };
  } catch (err) {
    return {
      error: `verification GET failed (${err instanceof Error ? err.message : String(err)}); the write itself was performed`,
    };
  }
}
