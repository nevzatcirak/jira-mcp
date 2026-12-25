import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgileClient, ENHANCED_ISSUE_LIST_BASE } from "./agileClient.js";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "../tools/registry.js";
import { registerJiraGetBoardBacklog } from "../tools/jiraGetBoardBacklog.js";
import { registerJiraGetBoardIssues } from "../tools/jiraGetBoardIssues.js";
import { registerJiraGetSprintIssues } from "../tools/jiraGetSprintIssues.js";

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

function makeContext(config: JiraConfig): ToolContext {
  const profile = new InstanceProfile({ ...config });
  const client = new RestClient({ ...config }, profile);
  return {
    config,
    profile,
    client,
    agile: new AgileClient(client, profile),
  };
}

type ToolResult = { content: [{ text: string }]; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;

function captureHandlers(
  ctx: ToolContext,
  registers: Array<(server: never, ctx: ToolContext) => void>,
): Record<string, Handler> {
  const handlers: Record<string, Handler> = {};
  const server = {
    registerTool(name: string, _config: unknown, handler: Handler) {
      handlers[name] = handler;
    },
  };
  for (const register of registers) register(server as never, ctx);
  return handlers;
}

const textOf = (res: { content: [{ text: string }] }): unknown => JSON.parse(res.content[0].text);

const issue = (key: string) => ({
  key,
  fields: {
    summary: `Summary ${key}`,
    issuetype: { name: "Task" },
    status: { name: "Open" },
    assignee: null,
    priority: { name: "Medium" },
    updated: "2026-01-14T10:33:00.000+0000",
    labels: [],
    parent: null,
  },
});

const cloudBase = `https://example.atlassian.net/rest/${ENHANCED_ISSUE_LIST_BASE}`;
const serverBase = "https://jira.example.com/rest/agile/1.0";

function makeCloudHandlers() {
  return captureHandlers(makeContext(cloudConfig), [
    registerJiraGetBoardBacklog,
    registerJiraGetBoardIssues,
    registerJiraGetSprintIssues,
  ]);
}

describe("agile issue-list routing — Cloud enhanced endpoints", () => {
  it("routes jira_get_board_backlog to the enhanced board backlog endpoint", async () => {
    expect(ENHANCED_ISSUE_LIST_BASE).toBe("software/1.0");
    fetchMock.mockResolvedValueOnce(jsonBody(200, { issues: [issue("CLD-1")], isLast: true }));
    const handlers = makeCloudHandlers();

    const res = await handlers.jira_get_board_backlog({
      boardId: 42,
      startAt: 0,
      maxResults: 25,
    });

    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(`${url.origin}${url.pathname}`).toBe(`${cloudBase}/board/42/backlog`);
    expect(url.searchParams.get("maxResults")).toBe("25");
    expect(url.searchParams.has("fields")).toBe(true);
    expect(url.searchParams.has("startAt")).toBe(false);
    expect(url.searchParams.has("nextPageToken")).toBe(false);

    const body = textOf(res) as Record<string, unknown>;
    expect(body).toMatchObject({
      boardId: 42,
      isLast: true,
      nextPageToken: null,
      hasMore: false,
    });
    expect(body).not.toHaveProperty("total");
    expect(body).not.toHaveProperty("startAt");
    expect(body).not.toHaveProperty("maxResults");
  });

  it("routes jira_get_board_issues to the enhanced board issue endpoint", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(200, { issues: [issue("CLD-2")], isLast: true }));
    const handlers = makeCloudHandlers();

    const res = await handlers.jira_get_board_issues({
      boardId: 42,
      startAt: 0,
      maxResults: 25,
    });

    expect(res.isError).toBeUndefined();
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(`${url.origin}${url.pathname}`).toBe(`${cloudBase}/board/42/issue`);
    const body = textOf(res) as { issues: Array<{ key: string }> };
    expect(body.issues[0]?.key).toBe("CLD-2");
  });

  it("routes jira_get_sprint_issues to the enhanced board sprint issue endpoint", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(200, { issues: [issue("CLD-3")], isLast: true }));
    const handlers = makeCloudHandlers();

    const res = await handlers.jira_get_sprint_issues({
      boardId: 42,
      sprintId: 77,
      startAt: 0,
      maxResults: 25,
    });

    expect(res.isError).toBeUndefined();
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(`${url.origin}${url.pathname}`).toBe(`${cloudBase}/board/42/sprint/77/issue`);
    const body = textOf(res) as Record<string, unknown>;
    expect(body).toMatchObject({ boardId: 42, sprintId: 77 });
  });

  it("uses token pagination: first page hasMore, second page isLast clears the token", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonBody(200, { issues: [issue("CLD-1")], nextPageToken: "tok-1", isLast: false }),
      )
      .mockResolvedValueOnce(
        jsonBody(200, { issues: [issue("CLD-2")], nextPageToken: "tok-2", isLast: true }),
      );
    const handlers = makeCloudHandlers();

    const first = textOf(
      await handlers.jira_get_board_backlog({ boardId: 42, maxResults: 1 }),
    ) as { isLast: boolean; nextPageToken: string | null; hasMore: boolean };
    expect(first).toMatchObject({ isLast: false, nextPageToken: "tok-1", hasMore: true });

    const second = textOf(
      await handlers.jira_get_board_backlog({
        boardId: 42,
        maxResults: 1,
        nextPageToken: first.nextPageToken,
      }),
    ) as { isLast: boolean; nextPageToken: string | null; hasMore: boolean };
    expect(second).toMatchObject({ isLast: true, nextPageToken: null, hasMore: false });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(firstUrl.searchParams.has("nextPageToken")).toBe(false);
    const secondUrl = new URL(String(fetchMock.mock.calls[1]?.[0]));
    expect(`${secondUrl.origin}${secondUrl.pathname}`).toBe(`${cloudBase}/board/42/backlog`);
    expect(secondUrl.searchParams.get("nextPageToken")).toBe("tok-1");
    expect(secondUrl.searchParams.has("startAt")).toBe(false);
  });

  it("stops when the server repeats the same nextPageToken", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, { issues: [issue("CLD-1")], nextPageToken: "tok-same", isLast: false }),
    );
    const handlers = makeCloudHandlers();

    const res = await handlers.jira_get_board_issues({
      boardId: 42,
      maxResults: 25,
      nextPageToken: "tok-same",
    });
    const body = textOf(res) as { isLast: boolean; nextPageToken: string | null; hasMore: boolean };
    expect(body).toMatchObject({ isLast: true, nextPageToken: null, hasMore: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses the detected deployment type when auto-detecting Cloud", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(200, { deploymentType: "Cloud", version: "1001.0.0" }))
      .mockResolvedValueOnce(jsonBody(200, { issues: [issue("AUTO-1")], isLast: true }));
    const handlers = captureHandlers(makeContext({ ...cloudConfig, instanceType: "auto" }), [
      registerJiraGetBoardBacklog,
    ]);

    const res = await handlers.jira_get_board_backlog({ boardId: 42, maxResults: 25 });
    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const infoUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(infoUrl.pathname).toBe("/rest/api/2/serverInfo");
    const backlogUrl = new URL(String(fetchMock.mock.calls[1]?.[0]));
    expect(`${backlogUrl.origin}${backlogUrl.pathname}`).toBe(`${cloudBase}/board/42/backlog`);
  });
});

describe("agile issue-list routing — Server/DC unchanged", () => {
  const cases: Array<{
    name: string;
    register: (server: never, ctx: ToolContext) => void;
    args: Record<string, unknown>;
    path: string;
  }> = [
    {
      name: "jira_get_board_backlog",
      register: registerJiraGetBoardBacklog,
      args: { boardId: 42, startAt: 0, maxResults: 25 },
      path: "/board/42/backlog",
    },
    {
      name: "jira_get_board_issues",
      register: registerJiraGetBoardIssues,
      args: { boardId: 42, startAt: 0, maxResults: 25 },
      path: "/board/42/issue",
    },
    {
      name: "jira_get_sprint_issues",
      register: registerJiraGetSprintIssues,
      args: { boardId: 42, sprintId: 77, startAt: 0, maxResults: 25 },
      path: "/board/42/sprint/77/issue",
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.name} keeps the Agile path and startAt/offset response`, async () => {
      fetchMock.mockResolvedValueOnce(
        jsonBody(200, {
          total: 2,
          startAt: 0,
          maxResults: 25,
          issues: [issue("SRV-1")],
        }),
      );
      const handlers = captureHandlers(makeContext(serverConfig), [testCase.register]);

      const res = await handlers[testCase.name]!(testCase.args);
      expect(res.isError).toBeUndefined();
      const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
      expect(`${url.origin}${url.pathname}`).toBe(`${serverBase}${testCase.path}`);
      expect(url.searchParams.get("startAt")).toBe("0");
      expect(url.searchParams.get("maxResults")).toBe("25");
      expect(url.searchParams.has("nextPageToken")).toBe(false);

      const body = textOf(res) as Record<string, unknown>;
      expect(body).toMatchObject({
        total: 2,
        startAt: 0,
        maxResults: 25,
        hasMore: true,
        nextStartAt: 1,
      });
      expect(body).not.toHaveProperty("isLast");
      expect(body).not.toHaveProperty("nextPageToken");
    });
  }
});

describe("agile issue-list routing — enhanced error surface", () => {
  it("maps an enhanced 404 to a structured error naming deployment and path, with no fallback", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(404, { errorMessages: ["Board does not exist"] }),
    );
    const handlers = makeCloudHandlers();
    const res = await handlers.jira_get_board_backlog({ boardId: 42, maxResults: 25 });

    expect(res.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const legacyUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(legacyUrl).not.toContain("/rest/agile/1.0/");

    const body = textOf(res) as {
      error: { code: string; message: string; hint: string; jiraErrors?: unknown };
    };
    expect(body.error.code).toBe("JIRA_404");
    expect(body.error.message).toContain("deployment type: cloud");
    expect(body.error.message).toContain(`/rest/${ENHANCED_ISSUE_LIST_BASE}/board/42/backlog`);
    expect(body.error.hint).toContain("Atlassian CHANGE 3193");
    expect(body.error.hint).toContain("30 January 2027");
    expect(body.error.hint).toContain("no fallback to the legacy Agile path");
    expect(body.error.jiraErrors).toBeDefined();
  });

  it("maps an enhanced 410 to JIRA_410 with the same structured hint", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(410, { errorMessages: ["The endpoint has been retired"] }),
    );
    const handlers = makeCloudHandlers();
    const res = await handlers.jira_get_board_issues({ boardId: 42, maxResults: 25 });

    expect(res.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = textOf(res) as { error: { code: string; message: string; hint: string } };
    expect(body.error.code).toBe("JIRA_410");
    expect(body.error.message).toContain("deployment type: cloud");
    expect(body.error.message).toContain(`/rest/${ENHANCED_ISSUE_LIST_BASE}/board/42/issue`);
    expect(body.error.hint).toContain("Atlassian CHANGE 3193");
  });
});
