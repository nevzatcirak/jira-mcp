import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import { registerJiraListProjects } from "./jiraListProjects.js";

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

type Handler = (args: {
  startAt?: number;
  maxResults?: number;
  query?: string;
}) => Promise<{ content: [{ text: string }]; isError?: boolean }>;

function captureHandler(ctx: ToolContext): Handler {
  const holder: { handler?: Handler } = {};
  const server = {
    registerTool(_name: string, _config: unknown, handler: Handler) {
      holder.handler = handler;
    },
  };
  registerJiraListProjects(server as never, ctx);
  return (args) => holder.handler!(args);
}

const textOf = (res: { content: [{ text: string }] }): unknown => JSON.parse(res.content[0].text);

const projects = [
  { key: "CI", name: "Common Infrastructure", id: "13817", projectTypeKey: "software" },
  { key: "CIM", name: "Cımber", id: "14000", projectTypeKey: "software" },
  { key: "ABC", name: "Citrine Copy", id: "13999", projectTypeKey: "business" },
  { key: "OTHER", name: "Other Project", id: "1", projectTypeKey: "software" },
];

describe("jira_list_projects query handling (Server/DC)", () => {
  it("uses server-side /project/search when a query is given (Jira 8+)", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, {
        startAt: 0,
        maxResults: 25,
        total: 2,
        isLast: true,
        values: [projects[0], projects[1]],
      }),
    );
    const handler = captureHandler(makeContext());
    const res = await handler({ query: "CI", maxResults: 25 });
    const body = textOf(res) as Record<string, unknown>;
    expect(body.total).toBe(2); // real match count, not the unfiltered total
    expect(body.projects).toEqual([
      { key: "CI", name: "Common Infrastructure", id: "13817", type: "software" },
      { key: "CIM", name: "Cımber", id: "14000", type: "software" },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as [URL];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/project/search?startAt=0&maxResults=25&query=CI");
  });

  it("falls back to /project with a client-side filter when /project/search is 404", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(404, { errorMessages: ["No resource found for path"] }))
      .mockResolvedValueOnce(jsonBody(200, projects));
    const handler = captureHandler(makeContext());
    const res = await handler({ query: "ci", maxResults: 25 });
    const body = textOf(res) as Record<string, unknown>;
    // key or name contains, case-insensitive: CI, CIM, and "Common Infrastructure Copy"
    expect(body.total).toBe(3);
    expect((body.projects as unknown[]).map((p) => (p as { key: string }).key)).toEqual(["CI", "CIM", "ABC"]);
    const [, fallbackInit] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(fallbackInit.method).toBe("GET");
  });

  it("paginates the client-side fallback after filtering (total = match count)", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(404, { errorMessages: [] }))
      .mockResolvedValueOnce(jsonBody(200, projects));
    const handler = captureHandler(makeContext());
    const res = await handler({ query: "CI", startAt: 2, maxResults: 1 });
    const body = textOf(res) as Record<string, unknown>;
    expect(body.total).toBe(3);
    expect(body.hasMore).toBe(false);
    expect(body.nextStartAt).toBeNull();
    expect((body.projects as { key: string }[])[0]?.key).toBe("ABC");
  });

  it("keeps the plain /project path when no query is given", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(200, projects));
    const handler = captureHandler(makeContext());
    const res = await handler({ maxResults: 25 });
    const body = textOf(res) as Record<string, unknown>;
    expect(body.total).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as [URL];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/project");
  });

  it("propagates non-404 errors from /project/search untouched", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(403, { errorMessages: ["You do not have permission"] }));
    const handler = captureHandler(makeContext());
    const res = await handler({ query: "CI" });
    expect(res.isError).toBe(true);
    const body = textOf(res) as { error: { code: string } };
    expect(body.error.code).toBe("JIRA_403");
  });
});
