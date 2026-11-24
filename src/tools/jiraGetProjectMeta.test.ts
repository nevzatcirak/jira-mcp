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

function makeContext(): ToolContext {
  const profile = new InstanceProfile({ ...serverConfig });
  return {
    config: serverConfig,
    profile,
    client: new RestClient({ ...serverConfig }, profile),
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
    expect(String(listUrl)).toBe("https://jira.example.com/rest/api/2/issue/createmeta/OCTOPUS/issuetypes");
    expect(String(fieldsUrl)).toBe("https://jira.example.com/rest/api/2/issue/createmeta/OCTOPUS/issuetypes/1");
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
