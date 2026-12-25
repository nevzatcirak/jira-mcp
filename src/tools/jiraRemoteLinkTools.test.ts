import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgileClient } from "../agile/agileClient.js";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import { registerAllTools } from "./registry.js";
import {
  projectRemoteLink,
  registerJiraListRemoteLinks,
  registerJiraRemoveRemoteLink,
} from "./jiraRemoteLinkTools.js";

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

function captureHandlers(
  config: JiraConfig,
  registers: Array<(server: never, ctx: ToolContext) => void>,
): Handler[] {
  const handlers: Handler[] = [];
  const ctx = makeContext(config);
  const server = {
    registerTool(_name: string, _config: unknown, handler: Handler) {
      handlers.push(handler);
    },
  };
  for (const register of registers) register(server as never, ctx);
  return handlers.map((handler) => (args) => handler(args));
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

describe("remote link tools — tools/list schema", () => {
  it("registers 36 tools and exposes both remote link schemas", () => {
    const { configs } = captureRegistry(makeContext(cloudConfig));
    expect(Object.keys(configs)).toHaveLength(36);

    const list = configs.jira_list_remote_links;
    expect(list).toBeDefined();
    expect(list?.description).toContain("remote link");
    expect(list?.inputSchema?.issueKey?.safeParse("ABC-123").success).toBe(true);
    expect(list?.inputSchema?.issueKey?.safeParse("").success).toBe(false);
    expect(list?.inputSchema?.issueKey?.safeParse(undefined).success).toBe(false);

    const remove = configs.jira_remove_remote_link;
    expect(remove).toBeDefined();
    expect(remove?.description).toMatch(/IRREVERSIBLE/i);
    expect(remove?.inputSchema?.issueKey?.safeParse("ABC-123").success).toBe(true);
    const linkId = remove?.inputSchema?.linkId;
    expect(linkId?.safeParse("10001").success).toBe(true);
    expect(linkId?.safeParse(10001).success).toBe(true);
    expect(linkId?.safeParse("").success).toBe(false);
    expect(linkId?.safeParse(0).success).toBe(false);
    expect(linkId?.safeParse(undefined).success).toBe(false);
  });
});

describe("jira_list_remote_links", () => {
  it("reads Cloud with GET api/3 and flattens object.url/title", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(200, [
        {
          id: 10001,
          globalId: "app-1:resource-7",
          relationship: "tests",
          application: { type: "example", name: "Example App" },
          object: {
            url: "https://example.com/spec-7",
            title: "Design spec",
          },
        },
      ]),
    );
    const [handler] = captureHandlers(cloudConfig, [registerJiraListRemoteLinks]);
    const res = await handler!({ issueKey: "CI-1" });
    expect(res.isError).toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(
      "https://example.atlassian.net/rest/api/3/issue/CI-1/remotelink",
    );
    expect(init.method ?? "GET").toBe("GET");

    expect(textOf(res)).toEqual({
      issueKey: "CI-1",
      count: 1,
      links: [
        {
          id: "10001",
          title: "Design spec",
          url: "https://example.com/spec-7",
          globalId: "app-1:resource-7",
          relationship: "tests",
          application: "Example App",
        },
      ],
    });
  });

  it("reads Server/DC with GET api/2 and returns count 0 for no links", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(200, []));
    const [handler] = captureHandlers(serverConfig, [registerJiraListRemoteLinks]);
    const res = await handler!({ issueKey: "OCT-1" });
    expect(res.isError).toBeUndefined();
    const [url] = fetchMock.mock.calls[0] as [URL];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/issue/OCT-1/remotelink");
    expect(textOf(res)).toEqual({ issueKey: "OCT-1", count: 0, links: [] });
  });

  it("projectRemoteLink falls back to url when title is missing and truncates long values", () => {
    const longUrl = `https://example.com/${"a".repeat(260)}`;
    const card = projectRemoteLink({ id: "5", object: { url: longUrl } });
    expect(card.id).toBe("5");
    expect(card.title).toBe(longUrl.slice(0, 200));
    expect(card.url).toBe(longUrl.slice(0, 200));
  });

  it("surfaces JIRA_404 and JIRA_403", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonBody(404, { errorMessages: ["Issue does not exist"] }))
      .mockResolvedValueOnce(
        jsonBody(403, { errorMessages: ["You do not have permission to view this issue"] }),
      );
    const [handler] = captureHandlers(serverConfig, [registerJiraListRemoteLinks]);

    const notFound = await handler!({ issueKey: "OCT-404" });
    expect(notFound.isError).toBe(true);
    const nfBody = textOf(notFound) as { error: { code: string; message: string } };
    expect(nfBody.error.code).toBe("JIRA_404");
    expect(nfBody.error.message).toContain("does not exist");

    const forbidden = await handler!({ issueKey: "OCT-403" });
    expect(forbidden.isError).toBe(true);
    const fbBody = textOf(forbidden) as { error: { code: string } };
    expect(fbBody.error.code).toBe("JIRA_403");
  });
});

describe("jira_remove_remote_link", () => {
  it("sends DELETE to the Cloud api/3 path with a URL-encoded linkId and returns confirmation", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const [handler] = captureHandlers(cloudConfig, [registerJiraRemoveRemoteLink]);
    const res = await handler!({ issueKey: "CI-1", linkId: "abc/123 45" });
    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(
      "https://example.atlassian.net/rest/api/3/issue/CI-1/remotelink/abc%2F123%2045",
    );
    expect(init.method).toBe("DELETE");
    expect(textOf(res)).toEqual({
      removed: true,
      issueKey: "CI-1",
      linkId: "abc/123 45",
    });
  });

  it("accepts a numeric linkId and uses Server/DC api/2", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const [handler] = captureHandlers(serverConfig, [registerJiraRemoveRemoteLink]);
    const res = await handler!({ issueKey: "OCT-1", linkId: 10001 });
    expect(res.isError).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(
      "https://jira.example.com/rest/api/2/issue/OCT-1/remotelink/10001",
    );
    expect(init.method).toBe("DELETE");
    expect(textOf(res)).toEqual({
      removed: true,
      issueKey: "OCT-1",
      linkId: "10001",
    });
  });

  it("surfaces JIRA_404 and JIRA_403", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonBody(404, { errorMessages: ["Remote link with id 999 does not exist"] }),
      )
      .mockResolvedValueOnce(
        jsonBody(403, { errorMessages: ["You do not have permission to delete this link"] }),
      );
    const [handler] = captureHandlers(serverConfig, [registerJiraRemoveRemoteLink]);

    const notFound = await handler!({ issueKey: "OCT-1", linkId: "999" });
    expect(notFound.isError).toBe(true);
    const nfBody = textOf(notFound) as { error: { code: string; message: string } };
    expect(nfBody.error.code).toBe("JIRA_404");
    expect(nfBody.error.message).toContain("does not exist");

    const forbidden = await handler!({ issueKey: "OCT-1", linkId: "999" });
    expect(forbidden.isError).toBe(true);
    const fbBody = textOf(forbidden) as { error: { code: string } };
    expect(fbBody.error.code).toBe("JIRA_403");
  });

  it("description carries an explicit IRREVERSIBLE confirmation warning", () => {
    const { configs } = captureRegistry(makeContext(cloudConfig));
    const description = configs.jira_remove_remote_link?.description ?? "";
    expect(description).toContain("IRREVERSIBLE");
    expect(description).toMatch(/confirmation/i);
  });
});
