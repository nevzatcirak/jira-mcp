import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { JiraMcpError, toMcpError } from "../util/errors.js";
import { asRecord, asString, type JiraJson } from "../util/json.js";
import type { ToolContext } from "./registry.js";

/** API maximum page size for createmeta issue-type / field pages. */
const METADATA_PAGE_SIZE = 200;
const MAX_PAGES = 100; // safety bound for pagination loops
/** Protective cap on the serialized tool response (same budget as provider call). */
const MAX_RESPONSE_BYTES = 200_000;
const MAX_ALLOWED_VALUES = 20;

const inputSchema = {
  project: z
    .string()
    .min(1)
    .optional()
    .describe("Project key or id (use this OR issueKey)"),
  issueKey: z
    .string()
    .min(1)
    .optional()
    .describe("Existing issue key; on Cloud the edit metadata of this issue is used"),
};

interface ProjectMetaResult {
  issueTypes: Record<string, unknown>[];
  truncated: boolean;
}

/**
 * Create/edit field metadata, shrunken for LLM consumption:
 * {projectKey, issueTypes: [{id, name, requiredFields: [{key, name, schema, allowedValues(<=20)}]}], truncated?}.
 *
 * - Server/DC: GET /rest/api/2/issue/createmeta?projectKeys=X&expand=projects.issuetypes.fields
 * - Cloud + issueKey: GET /rest/api/2/issue/{key}/editmeta (createmeta is deprecated there)
 * - Cloud + project (and Server 404 fallback): paginated project-scoped
 *   GET /rest/api/2/issue/createmeta/{project}/issuetypes (+ per-type field fetch)
 */
export function registerJiraGetProjectMeta(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "jira_get_project_meta",
    {
      title: "Get project field metadata",
      description:
        "Show the required fields (key, name, schema, allowed values) per issue " +
        "type for a project — call before jira_create_issue / jira_update_issue " +
        "to use correct field names and formats.",
      inputSchema,
    },
    async (args) => {
      try {
        if (!args.project && !args.issueKey) {
          throw new JiraMcpError({
            code: "INVALID_ARGUMENT",
            message: "Provide either 'project' or 'issueKey'",
            hint: "project is the key of the project to inspect; issueKey can be used on Cloud to get edit metadata.",
          });
        }
        const { type } = await ctx.profile.resolve();
        const projectKey = args.project ?? extractProjectKey(args.issueKey as string);
        const result =
          type === "cloud"
            ? await cloudIssueTypes(ctx, args, projectKey)
            : await serverIssueTypes(ctx, projectKey);
        const body: Record<string, unknown> = {
          projectKey,
          issueTypes: result.issueTypes,
        };
        if (result.truncated) body.truncated = true;
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

function extractProjectKey(issueKey: string): string {
  const match = /^([A-Za-z][A-Za-z0-9_]*)-\d+$/.exec(issueKey.trim());
  if (!match) {
    return issueKey.trim(); // maybe a numeric id; pass through
  }
  return match[1] as string;
}

/** Server/DC: single createmeta call with expanded issuetype fields.
 *  Some newer Server/DC versions (e.g. 10.3.x) removed the legacy createmeta
 *  endpoint (HTTP 404) — there we fall back to the project-scoped
 *  /issue/createmeta/{project}/issuetypes path (also used on Cloud). */
async function serverIssueTypes(
  ctx: ToolContext,
  projectKey: string,
): Promise<ProjectMetaResult> {
  try {
    const payload = asRecord(
      await ctx.client.request("api/2/issue/createmeta", {
        query: { projectKeys: projectKey, expand: "projects.issuetypes.fields" },
      }),
    );
    const projects = Array.isArray(payload?.projects) ? payload.projects : [];
    const project = asRecord(projects[0]);
    const issuetypes = Array.isArray(project?.issuetypes) ? project.issuetypes : [];
    return {
      issueTypes: issuetypes.map((raw) => {
        const it = asRecord(raw);
        return {
          id: asString(it?.id),
          name: asString(it?.name),
          requiredFields: requiredFieldsFromMap(asRecord(it?.fields)),
        };
      }),
      truncated: false,
    };
  } catch (err) {
    if (err instanceof JiraMcpError && err.code === "JIRA_404") {
      // Legacy createmeta is gone on this instance — project-scoped fallback.
      return await scopedIssueTypes(ctx, projectKey);
    }
    throw err;
  }
}

/**
 * Project-scoped createmeta: GET /rest/api/2/issue/createmeta/{project}/issuetypes
 * (+ one field fetch per issue type, paginated). Used on Cloud and as the
 * Server/DC fallback when the legacy createmeta endpoint returns 404
 * (verified on Server 10.3.20: this path answers HTTP 200).
 *
 * All issue types are fetched (paginated, no 10-item cap) and the serialized
 * result is bounded by MAX_RESPONSE_BYTES; when the budget is hit the response
 * is cut and `truncated: true` is reported.
 */
async function scopedIssueTypes(
  ctx: ToolContext,
  projectKey: string,
): Promise<ProjectMetaResult> {
  const projectPath = `api/2/issue/createmeta/${encodeURIComponent(projectKey)}`;
  const types = await fetchAllIssueTypes(ctx, projectPath);
  const issueTypes: Record<string, unknown>[] = [];
  let truncated = false;

  for (const raw of types) {
    const it = asRecord(raw);
    const id = asString(it?.id);
    if (!id) continue;
    const fields = await fetchIssueTypeFields(
      ctx,
      `${projectPath}/issuetypes/${encodeURIComponent(id)}`,
    );
    const entry = {
      id,
      name: asString(it?.name),
      requiredFields: requiredFieldsFromList(fields),
    };
    const bytes = Buffer.byteLength(
      JSON.stringify({ projectKey, issueTypes: [...issueTypes, entry] }),
      "utf8",
    );
    if (bytes > MAX_RESPONSE_BYTES) {
      truncated = true;
      break;
    }
    issueTypes.push(entry);
  }
  return { issueTypes, truncated };
}

/** Fetch every issue type of a project, following startAt/total pagination. */
async function fetchAllIssueTypes(
  ctx: ToolContext,
  projectPath: string,
): Promise<unknown[]> {
  const all: unknown[] = [];
  let startAt = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const payload = asRecord(
      await ctx.client.request(`${projectPath}/issuetypes`, {
        query: { startAt, maxResults: METADATA_PAGE_SIZE },
      }),
    );
    const items = extractIssueTypes(payload);
    all.push(...items);
    if (items.length === 0) break;
    const total = typeof payload?.total === "number" ? payload.total : null;
    const hasMore = total !== null ? all.length < total : payload?.isLast === false;
    if (!hasMore) break;
    startAt += items.length;
  }
  return all;
}

/** Fetch every field of one issue type, following startAt/total pagination. */
async function fetchIssueTypeFields(
  ctx: ToolContext,
  fieldsPath: string,
): Promise<unknown[]> {
  const all: unknown[] = [];
  let startAt = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const payload = asRecord(
      await ctx.client.request(fieldsPath, {
        query: { startAt, maxResults: METADATA_PAGE_SIZE },
      }),
    );
    const items = extractFields(payload);
    all.push(...items);
    if (items.length === 0) break;
    const total = typeof payload?.total === "number" ? payload.total : null;
    const hasMore = total !== null ? all.length < total : payload?.isLast === false;
    if (!hasMore) break;
    startAt += items.length;
  }
  return all;
}

/** Cloud: editmeta for an issue key, or per-issue-type createmeta for a project. */
async function cloudIssueTypes(
  ctx: ToolContext,
  args: { project?: string; issueKey?: string },
  projectKey: string,
): Promise<ProjectMetaResult> {
  if (args.issueKey) {
    const payload = asRecord(
      await ctx.client.request(`api/2/issue/${encodeURIComponent(args.issueKey)}/editmeta`),
    );
    return {
      issueTypes: [
        {
          id: null,
          name: "edit",
          requiredFields: requiredFieldsFromMap(asRecord(payload?.fields)),
        },
      ],
      truncated: false,
    };
  }
  return await scopedIssueTypes(ctx, projectKey);
}

function extractIssueTypes(payload: Record<string, unknown> | null): unknown[] {
  for (const key of ["issueTypes", "values"]) {
    const items = payload?.[key];
    if (Array.isArray(items)) return items;
  }
  return [];
}

/**
 * Field metadata shapes across Jira versions:
 * - Cloud + newer Server/DC: `fields: FieldCreateMetadata[]` (array)
 * - legacy paginated wrapper: `values: [...]`
 * - OpenAPI alternate: `results: [...]`
 * - legacy Server/DC expand/editmeta: `fields: { <fieldId>: {...} }` (object map)
 */
function extractFields(payload: Record<string, unknown> | null): unknown[] {
  if (Array.isArray(payload?.fields)) return payload.fields;
  if (Array.isArray(payload?.values)) return payload.values;
  if (Array.isArray(payload?.results)) return payload.results;
  const map = asRecord(payload?.fields);
  if (!map) return [];
  const out: Record<string, unknown>[] = [];
  for (const [key, value] of Object.entries(map)) {
    const record = asRecord(value);
    if (record) out.push({ fieldId: key, key, ...record });
  }
  return out;
}

/** createmeta expand / editmeta shape: fields keyed by field id. */
function requiredFieldsFromMap(fieldsMap: JiraJson | null): Record<string, unknown>[] {
  if (!fieldsMap) return [];
  return Object.entries(fieldsMap)
    .filter(([, f]) => asRecord(f)?.required === true)
    .map(([key, f]) => projectField(key, asRecord(f)))
    .filter((f): f is Record<string, unknown> => f !== null);
}

/** Array/list shape: FieldCreateMetadata[] (fields, values or results). */
function requiredFieldsFromList(values: unknown[]): Record<string, unknown>[] {
  return values
    .map((f) => {
      const record = asRecord(f);
      if (!record || record.required !== true) return null;
      const key = asString(record.fieldId) ?? asString(record.key);
      return key ? projectField(key, record) : null;
    })
    .filter((f): f is Record<string, unknown> => f !== null);
}

function projectField(
  key: string,
  field: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!field) return null;
  const schema = asRecord(field.schema);
  const allowedValues = Array.isArray(field.allowedValues)
    ? field.allowedValues.slice(0, MAX_ALLOWED_VALUES)
    : undefined;
  const out: Record<string, unknown> = {
    key,
    name: asString(field.name),
    schema: {
      type: asString(schema?.type),
      ...(asString(schema?.items) ? { items: asString(schema?.items) } : {}),
      ...(asString(schema?.system) ? { system: asString(schema?.system) } : {}),
      ...(asString(schema?.custom) ? { custom: asString(schema?.custom) } : {}),
    },
  };
  if (allowedValues) out.allowedValues = allowedValues; // first 20 only
  return out;
}
