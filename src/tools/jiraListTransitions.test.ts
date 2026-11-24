import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import { registerJiraListTransitions } from "./jiraListTransitions.js";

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
  registerJiraListTransitions(server as never, ctx);
  return handler;
}

const textOf = (res: { content: [{ text: string }] }): unknown => JSON.parse(res.content[0].text);

describe("jira_list_transitions with expand=transitions.fields", () => {
  it("sends expand=transitions.fields and projects requiredFields per transition", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, {
        transitions: [
          {
            id: "21",
            name: "Active",
            to: { id: "3", name: "Active" },
            fields: {
              timetracking: {
                key: "timetracking",
                name: "Time Tracking",
                required: true,
                schema: { type: "timetracking", system: "timetracking" },
              },
              description: {
                key: "description",
                name: "Description",
                required: false,
                schema: { type: "string", system: "description" },
              },
            },
          },
          { id: "31", name: "Done", to: { id: "5", name: "Done" } }, // no fields
        ],
      }),
    );
    const handler = captureHandler(makeContext());
    const res = await handler({ issueKey: "OCT-1356" });
    const body = textOf(res) as {
      transitions: {
        id: string;
        name: string;
        toStatus: string;
        requiredFields: { key: string; name: string; required: boolean; schema: Record<string, unknown> }[];
      }[];
    };
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/issue/OCT-1356/transitions?expand=transitions.fields");
    expect((init.method ?? "GET")).toBe("GET");
    expect(body.transitions).toEqual([
      {
        id: "21",
        name: "Active",
        toStatus: "Active",
        requiredFields: [
          {
            key: "timetracking",
            name: "Time Tracking",
            required: true,
            schema: { type: "timetracking", system: "timetracking" },
          },
          {
            key: "description",
            name: "Description",
            required: false,
            schema: { type: "string", system: "description" },
          },
        ],
      },
      { id: "31", name: "Done", toStatus: "Done", requiredFields: [] },
    ]);
  });
});
