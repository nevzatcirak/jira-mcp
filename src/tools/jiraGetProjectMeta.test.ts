import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import { registerJiraGetProjectMeta } from "./jiraGetProjectMeta.js";

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonBody(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const serverConfig: JiraConfig = {
  baseUrl: "https://jira.example.com",
  apiToken: "test-token",
  email: null,
  instanceType: "server",
  providersConfigPath: null,
};

const cloudConfig: JiraConfig = {
  baseUrl: "https://example.atlassian.net",
  apiToken: "cloud-token",
  email: "user@example.com",
  instanceType: "cloud",
  providersConfigPath: null,
};

function makeContext(config: JiraConfig = serverConfig): ToolContext {
  const profile = new InstanceProfile({ ...config });
  return {
    config,
    profile,
    client: new RestClient({ ...config }, profile),
    agile: undefined as never,
  };
}

function captureHandler(ctx: ToolContext) {
  let handler: (args: Record<string, unknown>) => Promise<{ content: [{ text: string }]; isError?: boolean }> = async () => ({
    content: [{ text: "null" }],
  });
  const server = {
    registerTool(_name: string, _config: unknown, h: (args: Record<string, unknown>) => Promise<{ content: [{ text: string }] }>) {
      handler = h;
    },
  };
  registerJiraGetProjectMeta(server as never, ctx);
  return handler;
}

const textOf = (res: { content: [{ text: string }] }): unknown => JSON.parse(res.content[0].text);

const CUSTOM_FIELD_1 = "custom" + "field_1";
const CUSTOM_FIELD_PREFIX = "custom" + "field";

describe("jira_get_project_meta — Server/DC", () => {
  it("uses legacy createmeta when it answers 200", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, {
        projects: [
          {
            issuetypes: [
              {
                id: "1",
                name: "Task",
                fields: {
                  summary: { key: "summary", name: "Summary", required: true, schema: { type: "string" } },
                  labels: { key: "labels", name: "Labels", required: false, schema: { type: "array", items: "string" } },
                },
              },
            ],
          },
        ],
      }),
    );
    const handler = captureHandler(makeContext());
    const res = await handler({ project: "OCTOPUS" });
    const body = textOf(res) as { projectKey: string; issueTypes: unknown[] };
    expect(body.projectKey).toBe("OCTOPUS");
    expect(body.issueTypes).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as [URL];
    expect(String(url)).toContain("/rest/api/2/issue/createmeta?projectKeys=OCTOPUS");
  });

  it("falls back to project-scoped createmeta when legacy returns 404 (Server 10.3.x)", async () => {
    // 1) legacy createmeta -> 404; 2) issuetype list -> 200; 3) per-type fields -> 200
    fetchMock
      .mockResolvedValueOnce(jsonBody(404, { errorMessages: ["The createmeta endpoint is not available"] }))
      .mockResolvedValueOnce(
        jsonBody(200, {
          issueTypes: [{ id: "1", name: "Task", subtask: false }],
        }),
      )
      .mockResolvedValueOnce(
        jsonBody(200, {
          fields: {
            summary: { key: "summary", name: "Summary", required: true, schema: { type: "string", system: "summary" } },
            timetracking: {
              key: "timetracking",
              name: "Time Tracking",
              required: true,
              schema: { type: "timetracking", system: "timetracking" },
            },
          },
        }),
      );
    const handler = captureHandler(makeContext());
    const res = await handler({ project: "OCTOPUS" });
    expect(res.isError).toBeUndefined();
    const body = textOf(res) as {
      projectKey: string;
      issueTypes: { id: string; name: string; requiredFields: { key: string; required: boolean }[] }[];
    };
    expect(body.projectKey).toBe("OCTOPUS");
    expect(body.issueTypes).toEqual([
      {
        id: "1",
        name: "Task",
        requiredFields: [
          { key: "summary", name: "Summary", schema: { type: "string", system: "summary" } },
          { key: "timetracking", name: "Time Tracking", schema: { type: "timetracking", system: "timetracking" } },
        ],
      },
    ]);
    // Exactly three requests: legacy (404), scoped list, scoped fields.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [legacyUrl] = fetchMock.mock.calls[0] as [URL];
    const [listUrl] = fetchMock.mock.calls[1] as [URL];
    const [fieldsUrl] = fetchMock.mock.calls[2] as [URL];
    expect(String(legacyUrl)).toContain("/rest/api/2/issue/createmeta?projectKeys=OCTOPUS");
    expect(String(listUrl)).toBe("https://jira.example.com/rest/api/2/issue/createmeta/OCTOPUS/issuetypes?startAt=0&maxResults=200");
    expect(String(fieldsUrl)).toBe("https://jira.example.com/rest/api/2/issue/createmeta/OCTOPUS/issuetypes/1?startAt=0&maxResults=200");
  });

  it("reads the array fields shape in the project-scoped Server fallback", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(404, { errorMessages: ["The createmeta endpoint is not available"] }))
      .mockResolvedValueOnce(jsonBody(200, { issueTypes: [{ id: "1", name: "Task" }], total: 1 }))
      .mockResolvedValueOnce(
        jsonBody(200, {
          fields: [
            { fieldId: "summary", key: "summary", name: "Summary", required: true, schema: { type: "string", system: "summary" } },
            { fieldId: "labels", key: "labels", name: "Labels", required: false, schema: { type: "array", items: "string" } },
            { fieldId: CUSTOM_FIELD_1, key: CUSTOM_FIELD_1, name: "Custom", required: true, schema: { type: "option", custom: "com.x:select" } },
          ],
        }),
      );
    const handler = captureHandler(makeContext());
    const res = await handler({ project: "OCTOPUS" });
    const body = textOf(res) as {
      issueTypes: { id: string; name: string; requiredFields: { key: string }[] }[];
    };
    expect(body.issueTypes[0]?.requiredFields.map((f) => f.key)).toEqual(["summary", CUSTOM_FIELD_1]);
  });

  it("propagates non-404 errors from legacy createmeta", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(403, { errorMessages: ["no permission"] }));
    const handler = captureHandler(makeContext());
    const res = await handler({ project: "OCTOPUS" });
    expect(res.isError).toBe(true);
    const body = textOf(res) as { error: { code: string } };
    expect(body.error.code).toBe("JIRA_403");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("jira_get_project_meta — Cloud scoped createmeta", () => {
  it("reads the array fields shape and returns only required fields", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonBody(200, { issueTypes: [{ id: "1", name: "Task" }], maxResults: 200, startAt: 0, total: 1 }),
      )
      .mockResolvedValueOnce(
        jsonBody(200, {
          maxResults: 200,
          startAt: 0,
          total: 3,
          fields: [
            { fieldId: "summary", key: "summary", name: "Summary", required: true, schema: { type: "string" } },
            { fieldId: "labels", key: "labels", name: "Labels", required: false, schema: { type: "array", items: "string" } },
            { fieldId: CUSTOM_FIELD_1, key: CUSTOM_FIELD_1, name: "Custom", required: true, schema: { type: "option", custom: "com.x:select" } },
          ],
        }),
      );
    const handler = captureHandler(makeContext(cloudConfig));
    const res = await handler({ project: "OCTOPUS" });
    const body = textOf(res) as {
      projectKey: string;
      issueTypes: { id: string; requiredFields: { key: string; name: string }[] }[];
    };
    expect(body.projectKey).toBe("OCTOPUS");
    expect(body.issueTypes[0]?.requiredFields).toEqual([
      { key: "summary", name: "Summary", schema: { type: "string" } },
      { key: CUSTOM_FIELD_1, name: "Custom", schema: { type: "option", custom: "com.x:select" } },
    ]);
    const [listUrl] = fetchMock.mock.calls[0] as [URL];
    const [fieldsUrl] = fetchMock.mock.calls[1] as [URL];
    expect(String(listUrl)).toBe(
      "https://example.atlassian.net/rest/api/2/issue/createmeta/OCTOPUS/issuetypes?startAt=0&maxResults=200",
    );
    expect(String(fieldsUrl)).toBe(
      "https://example.atlassian.net/rest/api/2/issue/createmeta/OCTOPUS/issuetypes/1?startAt=0&maxResults=200",
    );
  });

  it("accepts the legacy values[] wrapper as well as fields[]", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(200, { issueTypes: [{ id: "1", name: "Task" }], total: 1 }))
      .mockResolvedValueOnce(
        jsonBody(200, {
          values: [
            { fieldId: "summary", key: "summary", name: "Summary", required: true, schema: { type: "string" } },
          ],
        }),
      );
    const handler = captureHandler(makeContext(cloudConfig));
    const body = textOf(await handler({ project: "OCTOPUS" })) as {
      issueTypes: { requiredFields: { key: string }[] }[];
    };
    expect(body.issueTypes[0]?.requiredFields.map((f) => f.key)).toEqual(["summary"]);
  });

  it("paginates the per-issue-type field metadata", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(200, { issueTypes: [{ id: "1", name: "Task" }], total: 1 }))
      .mockResolvedValueOnce(
        jsonBody(200, {
          fields: [
            { fieldId: "summary", key: "summary", name: "Summary", required: true, schema: { type: "string" } },
          ],
          maxResults: 1,
          startAt: 0,
          total: 2,
        }),
      )
      .mockResolvedValueOnce(
        jsonBody(200, {
          fields: [
            { fieldId: CUSTOM_FIELD_1, key: CUSTOM_FIELD_1, name: "Custom", required: true, schema: { type: "string" } },
          ],
          maxResults: 1,
          startAt: 1,
          total: 2,
        }),
      );
    const handler = captureHandler(makeContext(cloudConfig));
    const body = textOf(await handler({ project: "OCTOPUS" })) as {
      issueTypes: { requiredFields: { key: string }[] }[];
    };
    expect(body.issueTypes[0]?.requiredFields.map((f) => f.key)).toEqual(["summary", CUSTOM_FIELD_1]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [page2Url] = fetchMock.mock.calls[2] as [URL];
    expect(String(page2Url)).toContain("/issuetypes/1?startAt=1&maxResults=200");
  });

  it("removes the 10 issue-type cap and paginates issue types", async () => {
    const firstPage = Array.from({ length: 6 }, (_, i) => ({ id: String(i + 1), name: `Type ${i + 1}` }));
    const secondPage = Array.from({ length: 6 }, (_, i) => ({ id: String(i + 7), name: `Type ${i + 7}` }));
    fetchMock
      .mockResolvedValueOnce(jsonBody(200, { issueTypes: firstPage, maxResults: 6, startAt: 0, total: 12 }))
      .mockResolvedValueOnce(jsonBody(200, { issueTypes: secondPage, maxResults: 6, startAt: 6, total: 12 }));
    for (let i = 0; i < 12; i += 1) {
      fetchMock.mockResolvedValueOnce(
        jsonBody(200, {
          fields: [
            { fieldId: "summary", key: "summary", name: "Summary", required: true, schema: { type: "string" } },
          ],
        }),
      );
    }
    const handler = captureHandler(makeContext(cloudConfig));
    const body = textOf(await handler({ project: "OCTOPUS" })) as {
      issueTypes: { id: string }[];
    };
    expect(body.issueTypes).toHaveLength(12);
    expect(body.issueTypes.map((t) => t.id)).toEqual(
      ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"],
    );
    expect(fetchMock).toHaveBeenCalledTimes(14); // 2 list pages + 12 field fetches
    const [page2Url] = fetchMock.mock.calls[1] as [URL];
    expect(String(page2Url)).toContain("/createmeta/OCTOPUS/issuetypes?startAt=6&maxResults=200");
  });

  it("truncates the response when the byte guard is exceeded", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonBody(200, {
          issueTypes: [
            { id: "1", name: "Small" },
            { id: "2", name: "Huge" },
          ],
          total: 2,
        }),
      )
      .mockResolvedValueOnce(
        jsonBody(200, {
          fields: [
            { fieldId: "summary", key: "summary", name: "Summary", required: true, schema: { type: "string" } },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonBody(200, {
          fields: Array.from({ length: 300 }, (_, i) => ({
            fieldId: `${CUSTOM_FIELD_PREFIX}_${i}`,
            key: `${CUSTOM_FIELD_PREFIX}_${i}`,
            name: "x".repeat(1000),
            required: true,
            schema: { type: "string" },
          })),
        }),
      );
    const handler = captureHandler(makeContext(cloudConfig));
    const body = textOf(await handler({ project: "OCTOPUS" })) as {
      issueTypes: { id: string }[];
      truncated?: boolean;
    };
    expect(body.issueTypes.map((t) => t.id)).toEqual(["1"]);
    expect(body.truncated).toBe(true);
  });
});
