import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import { registerJiraSearchIssues } from "./jiraSearchIssues.js";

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
  return {
    config,
    profile,
    client: new RestClient({ ...config }, profile),
    agile: undefined as never,
  };
}

type Handler = (args: {
  jql: string;
  startAt?: number;
  maxResults?: number;
  fields?: string[];
  nextPageToken?: string;
}) => Promise<{ content: [{ text: string }]; isError?: boolean }>;

function captureHandler(ctx: ToolContext): Handler {
  let handler: Handler = async () => ({ content: [{ text: "null" }] });
  const server = {
    registerTool(_name: string, _config: unknown, h: Handler) {
      handler = h;
    },
  };
  registerJiraSearchIssues(server as never, ctx);
  return (args) => handler(args);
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

describe("jira_search_issues — Server/DC", () => {
  it("keeps POST api/2/search with startAt pagination and the existing response shape", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, {
        total: 2,
        startAt: 0,
        maxResults: 25,
        issues: [issue("ABC-1")],
      }),
    );
    const handler = captureHandler(makeContext(serverConfig));
    const res = await handler({ jql: "project = ABC", startAt: 0, maxResults: 25 });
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
    expect((body.issues as { key: string }[])[0]?.key).toBe("ABC-1");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/search");
    expect(init.method).toBe("POST");
    const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(sent.jql).toBe("project = ABC");
    expect(sent.startAt).toBe(0);
    expect(sent.maxResults).toBe(25);
  });

  it("maps a 410 from api/2/search to a structured error with the CHANGE-2046 hint", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(410, { errorMessages: ["The search endpoint has been removed"] }),
    );
    const handler = captureHandler(makeContext(serverConfig));
    const res = await handler({ jql: "project = ABC", startAt: 0, maxResults: 25 });
    expect(res.isError).toBe(true);
    const body = textOf(res) as {
      error: { code: string; message: string; hint: string; jiraErrors?: { errorMessages?: string[] } };
    };
    expect(body.error.code).toBe("JIRA_410");
    expect(body.error.message).toContain("The search endpoint has been removed");
    expect(body.error.hint).toBe(
      "search endpoint retired on Jira Cloud (CHANGE-2046) — set JIRA_INSTANCE_TYPE=cloud or auto so the server routes to api/3/search/jql",
    );
    expect(body.error.jiraErrors?.errorMessages).toEqual(["The search endpoint has been removed"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("jira_search_issues — Cloud", () => {
  it("uses POST api/3/search/jql and returns token pagination metadata without total", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, {
        issues: [issue("CLD-1")],
        nextPageToken: "tok-1",
        isLast: false,
      }),
    );
    const handler = captureHandler(makeContext(cloudConfig));
    const res = await handler({ jql: "project = CLD", startAt: 0, maxResults: 25 });
    const body = textOf(res) as Record<string, unknown>;

    expect(body).toMatchObject({
      isLast: false,
      nextPageToken: "tok-1",
      hasMore: true,
    });
    expect(body).not.toHaveProperty("total");
    expect(body).not.toHaveProperty("startAt");
    expect(body).not.toHaveProperty("maxResults");
    expect((body.issues as { key: string }[])[0]?.key).toBe("CLD-1");

    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe("https://example.atlassian.net/rest/api/3/search/jql");
    expect(init.method).toBe("POST");
    const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(sent.jql).toBe("project = CLD");
    expect(sent.maxResults).toBe(25);
    expect(Array.isArray(sent.fields)).toBe(true);
    expect(sent).not.toHaveProperty("nextPageToken");
    expect(sent).not.toHaveProperty("startAt");
  });

  it("sends nextPageToken in the body and clears it on the last page (isLast:true)", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonBody(200, { issues: [issue("CLD-1")], nextPageToken: "tok-1", isLast: false }),
      )
      .mockResolvedValueOnce(
        jsonBody(200, { issues: [issue("CLD-2")], nextPageToken: "tok-2", isLast: true }),
      );
    const handler = captureHandler(makeContext(cloudConfig));

    const first = textOf(await handler({ jql: "project = CLD", maxResults: 1 })) as {
      nextPageToken: string;
      hasMore: boolean;
    };
    expect(first.nextPageToken).toBe("tok-1");
    expect(first.hasMore).toBe(true);

    const res = await handler({
      jql: "project = CLD",
      maxResults: 1,
      nextPageToken: first.nextPageToken,
    });
    const second = textOf(res) as Record<string, unknown>;
    expect(second).toMatchObject({
      isLast: true,
      nextPageToken: null,
      hasMore: false,
    });
    expect(second).not.toHaveProperty("total");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [secondUrl, secondInit] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(String(secondUrl)).toBe("https://example.atlassian.net/rest/api/3/search/jql");
    const sent = JSON.parse(String(secondInit.body)) as Record<string, unknown>;
    expect(sent.nextPageToken).toBe("tok-1");
  });

  it("does not include an undefined total field in the JSON response", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, { issues: [], isLast: true }),
    );
    const handler = captureHandler(makeContext(cloudConfig));
    const res = await handler({ jql: "project = CLD", maxResults: 25 });
    const rawText = res.content[0].text;
    expect(rawText).not.toContain("total");
    const body = JSON.parse(rawText) as Record<string, unknown>;
    expect(body.hasMore).toBe(false);
    expect(body.nextPageToken).toBeNull();
  });
});

describe("jira_search_issues — instance type auto detection", () => {
  it("routes to the Cloud branch when serverInfo reports deploymentType Cloud", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(200, { deploymentType: "Cloud", version: "1001.0.0" }))
      .mockResolvedValueOnce(
        jsonBody(200, { issues: [issue("AUTO-1")], nextPageToken: "tok-auto", isLast: false }),
      );
    const autoConfig: JiraConfig = {
      ...cloudConfig,
      instanceType: "auto",
    };
    const handler = captureHandler(makeContext(autoConfig));
    const res = await handler({ jql: "project = AUTO", maxResults: 25 });
    const body = textOf(res) as Record<string, unknown>;

    expect(res.isError).toBeUndefined();
    expect(body.hasMore).toBe(true);
    expect(body.nextPageToken).toBe("tok-auto");
    expect((body.issues as { key: string }[])[0]?.key).toBe("AUTO-1");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [infoUrl] = fetchMock.mock.calls[0] as [URL];
    const [searchUrl, searchInit] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(String(infoUrl)).toBe("https://example.atlassian.net/rest/api/2/serverInfo");
    expect(String(searchUrl)).toBe("https://example.atlassian.net/rest/api/3/search/jql");
    expect(searchInit.method).toBe("POST");
  });
});
