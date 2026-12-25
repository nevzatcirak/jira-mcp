import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgileClient } from "../agile/agileClient.js";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import { registerAllTools } from "./registry.js";
import {
  projectSavedFilter,
  registerJiraListSavedFilters,
  registerJiraRunSavedFilter,
} from "./jiraSavedFilterTools.js";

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

const cloudConfig: JiraConfig = {
  baseUrl: "https://example.atlassian.net",
  apiToken: "test-token",
  email: "user@example.com",
  instanceType: "cloud",
  providersConfigPath: null,
};

const serverConfig: JiraConfig = {
  baseUrl: "https://jira.example.com",
  apiToken: "test-token",
  email: null,
  instanceType: "server",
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
interface ToolConfig {
  description?: string;
  inputSchema?: Record<
    string,
    { safeParse: (value: unknown) => { success: boolean; data?: unknown } }
  >;
}

function captureHandler(
  config: JiraConfig,
  register: (server: never, ctx: ToolContext) => void,
): Handler {
  const holder: { handler?: Handler } = {};
  const server = {
    registerTool(_name: string, _config: unknown, handler: Handler) {
      holder.handler = handler;
    },
  };
  register(server as never, makeContext(config));
  return (args) => holder.handler!(args);
}

function captureRegistry(ctx: ToolContext): {
  configs: Record<string, ToolConfig>;
} {
  const configs: Record<string, ToolConfig> = {};
  const server = {
    registerTool(name: string, config: unknown, handler: Handler) {
      void handler;
      configs[name] = config as ToolConfig;
    },
  };
  registerAllTools(server as never, ctx);
  return { configs };
}

const textOf = (res: { content: [{ text: string }] }): unknown =>
  JSON.parse(res.content[0].text);

const issue = (key: string) => ({
  key,
  fields: {
    summary: `Summary ${key}`,
    issuetype: { name: "Task" },
    status: { name: "Open" },
    assignee: { displayName: "Jane Doe" },
    priority: { name: "High" },
    updated: "2026-01-14T10:33:00.000+0000",
    labels: ["ops"],
    parent: { key: "ABC-1" },
  },
});

const expectedCard = (key: string) => ({
  key,
  summary: `Summary ${key}`,
  type: "Task",
  status: "Open",
  assignee: "Jane Doe",
  priority: "High",
  labels: ["ops"],
  parent: "ABC-1",
  updated: "2026-01-14",
});

const cloudFilter = {
  id: 10001,
  name: "My open bugs",
  description: "All open bugs",
  owner: { name: "jdoe", accountId: "acc-1", displayName: "John Doe" },
  jql: "project = ABC AND issuetype = Bug",
  favourite: true,
  viewUrl: "https://example.atlassian.net/issues/?filter=10001",
};

describe("saved filter tools — tools/list schema", () => {
  it("registers 39 tools and exposes both filter tool schemas", () => {
    const { configs } = captureRegistry(makeContext(cloudConfig));
    expect(Object.keys(configs)).toHaveLength(39);

    const list = configs.jira_list_saved_filters;
    expect(list).toBeDefined();
    expect(list?.inputSchema?.name?.safeParse("open").success).toBe(true);
    expect(list?.inputSchema?.name?.safeParse(undefined).success).toBe(true);
    const listMax = list?.inputSchema?.maxResults;
    expect(listMax?.safeParse(undefined)).toEqual({ success: true, data: 25 });
    expect(listMax?.safeParse(100).success).toBe(true);
    expect(listMax?.safeParse(101).success).toBe(false);
    expect(listMax?.safeParse(0).success).toBe(false);

    const run = configs.jira_run_saved_filter;
    expect(run).toBeDefined();
    expect(run?.inputSchema?.filterId?.safeParse("10001").success).toBe(true);
    expect(run?.inputSchema?.filterId?.safeParse("").success).toBe(false);
    expect(run?.inputSchema?.filterId?.safeParse(undefined).success).toBe(false);
    expect(run?.inputSchema?.filterId?.safeParse(10001).success).toBe(false);
    expect(run?.inputSchema?.startAt?.safeParse(undefined)).toEqual({
      success: true,
      data: 0,
    });
    expect(run?.inputSchema?.startAt?.safeParse(-1).success).toBe(false);
    const runMax = run?.inputSchema?.maxResults;
    expect(runMax?.safeParse(undefined)).toEqual({ success: true, data: 25 });
    expect(runMax?.safeParse(100).success).toBe(true);
    expect(runMax?.safeParse(101).success).toBe(false);
    expect(run?.inputSchema?.fields?.safeParse(["storypoints"]).success).toBe(true);
    expect(run?.inputSchema?.fields?.safeParse(undefined).success).toBe(true);
    expect(run?.inputSchema?.fields?.safeParse("storypoints").success).toBe(false);
  });
});

describe("jira_list_saved_filters", () => {
  it("reads Cloud GET api/3/filter/favourite and maps filters", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(200, [cloudFilter]));
    const handler = captureHandler(cloudConfig, registerJiraListSavedFilters);
    const res = await handler({});
    expect(res.isError).toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(
      "https://example.atlassian.net/rest/api/3/filter/favourite",
    );
    expect(init.method ?? "GET").toBe("GET");
    expect(textOf(res)).toEqual({
      count: 1,
      filters: [
        {
          id: "10001",
          name: "My open bugs",
          description: "All open bugs",
          owner: { name: "jdoe", accountId: "acc-1", displayName: "John Doe" },
          jql: "project = ABC AND issuetype = Bug",
          favourite: true,
          viewUrl: "https://example.atlassian.net/issues/?filter=10001",
        },
      ],
    });
  });

  it("reads Server/DC GET api/2/filter/favourite and returns count 0 for an empty list", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(200, []));
    const handler = captureHandler(serverConfig, registerJiraListSavedFilters);
    const res = await handler({});
    expect(res.isError).toBeUndefined();
    const [url] = fetchMock.mock.calls[0] as [URL];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/filter/favourite");
    expect(textOf(res)).toEqual({ count: 0, filters: [] });
  });

  it("filters by name case-insensitively, slices to maxResults and marks truncated", async () => {
    const longText = "d".repeat(260);
    const longUrl = `https://jira.example.com/issues/?filter=${"9".repeat(240)}`;
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, [
        {
          id: "1",
          name: "My Open Bugs",
          description: longText,
          owner: { displayName: "Ada Lovelace" },
          jql: "project = ABC AND status = Open",
          viewUrl: longUrl,
        },
        { id: "2", name: "Release Train", jql: "project = REL" },
        { id: "3", name: "open tasks", jql: "assignee = currentUser() AND status = Open" },
      ]),
    );
    const handler = captureHandler(serverConfig, registerJiraListSavedFilters);
    const res = await handler({ name: "OPEN", maxResults: 1 });
    expect(res.isError).toBeUndefined();
    const body = textOf(res) as {
      count: number;
      truncated?: boolean;
      filters: Array<Record<string, unknown>>;
    };
    expect(body.count).toBe(1);
    expect(body.truncated).toBe(true);
    expect(body.filters).toHaveLength(1);
    const first = body.filters[0]!;
    expect(first.id).toBe("1");
    expect(first.name).toBe("My Open Bugs");
    expect(first.owner).toEqual({ displayName: "Ada Lovelace" });
    expect(String(first.description).length).toBe(200);
    expect(first.description).toBe(longText.slice(0, 200));
    expect(String(first.viewUrl).length).toBe(200);
    expect(first.viewUrl).toBe(longUrl.slice(0, 200));

    fetchMock.mockResolvedValueOnce(
      jsonBody(200, [
        { id: "2", name: "Release Train", jql: "project = REL" },
        { id: "3", name: "open tasks", jql: "assignee = currentUser()" },
      ]),
    );
    const all = await handler({ name: "release", maxResults: 25 });
    const allBody = textOf(all) as {
      count: number;
      truncated?: boolean;
      filters: Array<Record<string, unknown>>;
    };
    expect(allBody.count).toBe(1);
    expect(allBody.truncated).toBeUndefined();
    expect(allBody.filters[0]?.id).toBe("2");
  });

  it("derives viewUrl from baseUrl when Jira omits it", () => {
    const filter = projectSavedFilter(
      { id: "42", name: "Mine", jql: "project = ABC" },
      "https://jira.example.com",
    );
    expect(filter.viewUrl).toBe("https://jira.example.com/issues/?filter=42");
    expect(projectSavedFilter({ id: "42", name: "Mine", jql: "project = ABC" })).toEqual({
      id: "42",
      name: "Mine",
      jql: "project = ABC",
    });
  });

  it("surfaces JIRA_404 and JIRA_403", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(404, { errorMessages: ["Not found"] }))
      .mockResolvedValueOnce(jsonBody(403, { errorMessages: ["Forbidden"] }));
    const handler = captureHandler(serverConfig, registerJiraListSavedFilters);

    const notFound = await handler({});
    expect(notFound.isError).toBe(true);
    expect((textOf(notFound) as { error: { code: string } }).error.code).toBe("JIRA_404");

    const forbidden = await handler({});
    expect(forbidden.isError).toBe(true);
    expect((textOf(forbidden) as { error: { code: string } }).error.code).toBe("JIRA_403");
  });

  it("rejects maxResults above the hard cap with INVALID_ARGUMENT", async () => {
    const handler = captureHandler(serverConfig, registerJiraListSavedFilters);
    const res = await handler({ maxResults: 101 });
    expect(res.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((textOf(res) as { error: { code: string } }).error.code).toBe("INVALID_ARGUMENT");
  });
});

describe("jira_run_saved_filter", () => {
  it("runs the filter JQL on Cloud through api/3/search/jql with token pagination", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonBody(200, {
          id: "10001",
          name: "My open bugs",
          jql: "project = ABC AND issuetype = Bug",
        }),
      )
      .mockResolvedValueOnce(
        jsonBody(200, {
          issues: [issue("ABC-1")],
          nextPageToken: "tok-1",
          isLast: false,
        }),
      );
    const handler = captureHandler(cloudConfig, registerJiraRunSavedFilter);
    const res = await handler({
      filterId: "10001",
      startAt: 0,
      maxResults: 10,
      fields: ["storypoints"],
    });
    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [filterUrl, filterInit] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(filterUrl)).toBe(
      "https://example.atlassian.net/rest/api/3/filter/10001",
    );
    expect(filterInit.method ?? "GET").toBe("GET");

    const [searchUrl, searchInit] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(String(searchUrl)).toBe(
      "https://example.atlassian.net/rest/api/3/search/jql",
    );
    expect(searchInit.method).toBe("POST");
    const sent = JSON.parse(String(searchInit.body)) as Record<string, unknown>;
    expect(sent.jql).toBe("project = ABC AND issuetype = Bug");
    expect(sent.maxResults).toBe(10);
    expect(sent.fields).toEqual(expect.arrayContaining(["summary", "storypoints"]));
    expect(sent).not.toHaveProperty("startAt");
    expect(sent).not.toHaveProperty("nextPageToken");

    expect(textOf(res)).toEqual({
      filter: {
        id: "10001",
        name: "My open bugs",
        jql: "project = ABC AND issuetype = Bug",
      },
      issues: [expectedCard("ABC-1")],
      isLast: false,
      nextPageToken: "tok-1",
      hasMore: true,
    });
  });

  it("runs the filter JQL on Server/DC through api/2/search with the same cards and pagination", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonBody(200, {
          id: 20002,
          name: "Release blockers",
          jql: "project = OCT AND priority = Blocker",
        }),
      )
      .mockResolvedValueOnce(
        jsonBody(200, {
          total: 3,
          startAt: 0,
          maxResults: 2,
          issues: [issue("OCT-1"), issue("OCT-2")],
        }),
      );
    const handler = captureHandler(serverConfig, registerJiraRunSavedFilter);
    const res = await handler({ filterId: "20002", startAt: 0, maxResults: 2 });
    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [filterUrl] = fetchMock.mock.calls[0] as [URL];
    expect(String(filterUrl)).toBe("https://jira.example.com/rest/api/2/filter/20002");

    const [searchUrl, searchInit] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(String(searchUrl)).toBe("https://jira.example.com/rest/api/2/search");
    expect(searchInit.method).toBe("POST");
    const sent = JSON.parse(String(searchInit.body)) as Record<string, unknown>;
    expect(sent.jql).toBe("project = OCT AND priority = Blocker");
    expect(sent.startAt).toBe(0);
    expect(sent.maxResults).toBe(2);
    expect(Array.isArray(sent.fields)).toBe(true);

    expect(textOf(res)).toEqual({
      filter: {
        id: "20002",
        name: "Release blockers",
        jql: "project = OCT AND priority = Blocker",
      },
      total: 3,
      startAt: 0,
      maxResults: 2,
      hasMore: true,
      nextStartAt: 2,
      issues: [expectedCard("OCT-1"), expectedCard("OCT-2")],
    });
  });

  it("returns an empty result normally when the filter matches no issues", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonBody(200, { id: "5", name: "Nothing", jql: "project = NONE" }),
      )
      .mockResolvedValueOnce(
        jsonBody(200, { total: 0, startAt: 0, maxResults: 25, issues: [] }),
      );
    const handler = captureHandler(serverConfig, registerJiraRunSavedFilter);
    const res = await handler({ filterId: "5" });
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toEqual({
      filter: { id: "5", name: "Nothing", jql: "project = NONE" },
      total: 0,
      startAt: 0,
      maxResults: 25,
      hasMore: false,
      nextStartAt: null,
      issues: [],
    });
  });

  it("returns JIRA_404/JIRA_403 on the filter GET without calling search", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(404, { errorMessages: ["Filter does not exist"] }))
      .mockResolvedValueOnce(jsonBody(403, { errorMessages: ["Forbidden"] }));
    const handler = captureHandler(serverConfig, registerJiraRunSavedFilter);

    const notFound = await handler({ filterId: "404" });
    expect(notFound.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const nfBody = textOf(notFound) as { error: { code: string; message: string } };
    expect(nfBody.error.code).toBe("JIRA_404");
    expect(nfBody.error.message).toContain("does not exist");

    const forbidden = await handler({ filterId: "403" });
    expect(forbidden.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const fbBody = textOf(forbidden) as { error: { code: string } };
    expect(fbBody.error.code).toBe("JIRA_403");
  });

  it("rejects maxResults above the hard cap with INVALID_ARGUMENT", async () => {
    const handler = captureHandler(serverConfig, registerJiraRunSavedFilter);
    const res = await handler({ filterId: "1", maxResults: 101 });
    expect(res.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((textOf(res) as { error: { code: string } }).error.code).toBe("INVALID_ARGUMENT");
  });
});
