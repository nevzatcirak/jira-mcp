import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgileClient } from "../agile/agileClient.js";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import { registerJiraGetBoardBacklog } from "./jiraGetBoardBacklog.js";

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
  const client = new RestClient({ ...serverConfig }, profile);
  return {
    config: serverConfig,
    profile,
    client,
    agile: new AgileClient(client, profile),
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
  registerJiraGetBoardBacklog(server as never, ctx);
  return handler;
}

describe("jira_get_board_backlog — Kanban boards without backlog", () => {
  it("converts 'Backlog is not available' into BACKLOG_NOT_AVAILABLE with a kanban hint", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(400, { errorMessages: ["Backlog is not available for this board."] }),
    );
    const handler = captureHandler(makeContext());
    const res = await handler({ boardId: 7, startAt: 0, maxResults: 25 });
    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text) as { error: { code: string; hint: string } };
    expect(body.error.code).toBe("BACKLOG_NOT_AVAILABLE");
    expect(body.error.hint).toBe(
      "Kanban boards have no backlog — use jira_get_board_issues with a JQL filter instead.",
    );
  });

  it("leaves unrelated 400s untouched (jql hint path still works)", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(400, { errorMessages: ["The value 'x' does not exist for field 'y'."] }),
    );
    const handler = captureHandler(makeContext());
    const res = await handler({ boardId: 7, startAt: 0, maxResults: 25, jql: "y = x" });
    expect(res.isError).toBe(true);
    const body = JSON.parse(res.content[0].text) as { error: { code: string; hint?: string } };
    expect(body.error.code).toBe("JIRA_400");
    expect(body.error.hint).toContain("jql not supported on backlog endpoint");
  });
});
