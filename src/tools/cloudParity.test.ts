import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import { registerJiraAddComment } from "./jiraAddComment.js";
import { registerJiraAddWorklog } from "./jiraAddWorklog.js";
import { registerJiraTransitionIssue } from "./jiraTransitionIssue.js";
import { registerJiraLinkIssues } from "./jiraLinkIssues.js";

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

function empty(status: number): Response {
  return new Response(null, { status });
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
  return {
    config,
    profile,
    client: new RestClient({ ...config }, profile),
    agile: undefined as never,
  };
}

type ToolResult = { content: [{ text: string }]; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;

function captureHandlers(
  ctx: ToolContext,
  registers: Array<(server: never, ctx: ToolContext) => void>,
): {
  handlers: Record<string, Handler>;
  configs: Record<string, Record<string, unknown>>;
} {
  const handlers: Record<string, Handler> = {};
  const configs: Record<string, Record<string, unknown>> = {};
  const server = {
    registerTool(name: string, config: unknown, handler: Handler) {
      handlers[name] = handler;
      configs[name] = config as Record<string, unknown>;
    },
  };
  for (const register of registers) register(server as never, ctx);
  return { handlers, configs };
}

const textOf = (res: { content: [{ text: string }] }): unknown => JSON.parse(res.content[0].text);

const adf = (text: string) => ({
  type: "doc",
  version: 1,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

describe("A3: comment/worklog/transition — Server/DC (api/2 + strings)", () => {
  it("jira_add_comment posts a plain string body to api/2", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(201, { id: "100", created: "2026-01-01T00:00:00.000+0000" }));
    const { handlers } = captureHandlers(makeContext(serverConfig), [registerJiraAddComment]);
    const res = await handlers.jira_add_comment({ issueKey: "ABC-1", comment: "hello" });
    expect(textOf(res)).toEqual({ id: "100", created: "2026-01-01T00:00:00.000+0000" });
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/issue/ABC-1/comment");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ body: "hello" });
  });

  it("jira_add_worklog posts a plain string comment to api/2", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(201, { id: "200", timeSpent: "1h", created: "2026-01-01T00:00:00.000+0000" }));
    const { handlers } = captureHandlers(makeContext(serverConfig), [registerJiraAddWorklog]);
    await handlers.jira_add_worklog({ issueKey: "ABC-1", timeSpent: "1h", comment: "worked" });
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/issue/ABC-1/worklog");
    expect(init.method).toBe("POST");
    const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(sent.timeSpent).toBe("1h");
    expect(sent.comment).toBe("worked");
  });

  it("jira_transition_issue posts a string comment to api/2", async () => {
    fetchMock.mockResolvedValueOnce(empty(204));
    const { handlers } = captureHandlers(makeContext(serverConfig), [registerJiraTransitionIssue]);
    await handlers.jira_transition_issue({
      issueKey: "ABC-1",
      transitionId: "21",
      comment: "Done",
    });
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/issue/ABC-1/transitions");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      transition: { id: "21" },
      update: { comment: [{ add: { body: "Done" } }] },
    });
  });
});

describe("A3: comment/worklog/transition — Cloud (api/3 + ADF)", () => {
  it("jira_add_comment posts an ADF body to api/3", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(201, { id: "100", created: "2026-01-01T00:00:00.000+0000" }));
    const { handlers } = captureHandlers(makeContext(cloudConfig), [registerJiraAddComment]);
    const res = await handlers.jira_add_comment({ issueKey: "ABC-1", comment: "hello" });
    expect(res.isError).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe("https://example.atlassian.net/rest/api/3/issue/ABC-1/comment");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ body: adf("hello") });
  });

  it("jira_add_worklog posts an ADF comment to api/3", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(201, { id: "200", timeSpent: "1h", created: "2026-01-01T00:00:00.000+0000" }));
    const { handlers } = captureHandlers(makeContext(cloudConfig), [registerJiraAddWorklog]);
    const res = await handlers.jira_add_worklog({ issueKey: "ABC-1", timeSpent: "1h", comment: "worked" });
    expect(res.isError).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe("https://example.atlassian.net/rest/api/3/issue/ABC-1/worklog");
    expect(init.method).toBe("POST");
    const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(sent.timeSpent).toBe("1h");
    expect(sent.comment).toEqual(adf("worked"));
  });

  it("jira_transition_issue posts an ADF comment to api/3", async () => {
    fetchMock.mockResolvedValueOnce(empty(204));
    const { handlers } = captureHandlers(makeContext(cloudConfig), [registerJiraTransitionIssue]);
    const res = await handlers.jira_transition_issue({
      issueKey: "ABC-1",
      transitionId: "21",
      comment: "Done",
    });
    expect(res.isError).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe("https://example.atlassian.net/rest/api/3/issue/ABC-1/transitions");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      transition: { id: "21" },
      update: { comment: [{ add: { body: adf("Done") } }] },
    });
  });
});

describe("A5: jira_link_issues requires both sides", () => {
  it("rejects missing inwardIssueKey or outwardIssueKey in the input schema", () => {
    const { configs } = captureHandlers(makeContext(serverConfig), [registerJiraLinkIssues]);
    const config = configs.jira_link_issues as {
      description: string;
      inputSchema: Record<string, { safeParse: (v: unknown) => { success: boolean } }>;
    };
    const schema = config.inputSchema;
    expect(schema.inwardIssueKey?.safeParse(undefined).success).toBe(false);
    expect(schema.outwardIssueKey?.safeParse(undefined).success).toBe(false);
    expect(schema.inwardIssueKey?.safeParse("ABC-1").success).toBe(true);
    expect(schema.outwardIssueKey?.safeParse("ABC-2").success).toBe(true);
    expect(config.description).toContain("linkType 'Relates', inwardIssueKey 'ABC-1', outwardIssueKey 'ABC-2'");
  });

  it("posts type + inwardIssue + outwardIssue to /issueLink", async () => {
    fetchMock.mockResolvedValueOnce(empty(201));
    const { handlers } = captureHandlers(makeContext(serverConfig), [registerJiraLinkIssues]);
    const res = await handlers.jira_link_issues({
      linkType: "Relates",
      inwardIssueKey: "ABC-1",
      outwardIssueKey: "ABC-2",
    });
    expect(res.content[0].text).toBe("Linked ABC-1 -> ABC-2 (type: Relates)");
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/issueLink");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      type: { name: "Relates" },
      inwardIssue: { key: "ABC-1" },
      outwardIssue: { key: "ABC-2" },
    });
  });
});
