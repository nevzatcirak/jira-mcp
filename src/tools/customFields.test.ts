import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgileClient } from "../agile/agileClient.js";
import { InstanceProfile } from "../client/InstanceProfile.js";
import { RestClient } from "../client/RestClient.js";
import type { JiraConfig } from "../config.js";
import type { ToolContext } from "./registry.js";
import { registerAllTools } from "./registry.js";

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

function makeContext(config: JiraConfig = serverConfig): ToolContext {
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
  inputSchema?: Record<string, { safeParse: (value: unknown) => { success: boolean } }>;
}

function captureToolRegistry(ctx: ToolContext): {
  handlers: Record<string, Handler>;
  configs: Record<string, ToolConfig>;
} {
  const handlers: Record<string, Handler> = {};
  const configs: Record<string, ToolConfig> = {};
  const server = {
    registerTool(name: string, config: unknown, handler: Handler) {
      handlers[name] = handler;
      configs[name] = config as ToolConfig;
    },
  };
  registerAllTools(server as never, ctx);
  return { handlers, configs };
}

const textOf = (res: { content: [{ text: string }] }): unknown => JSON.parse(res.content[0].text);

const EPIC_NAME_FIELD = "custom" + "field_10008";
const EPIC_LINK_FIELD = "custom" + "field_10006";

describe("customFields — tool schema and tool count", () => {
  it("keeps 36 tools and exposes customFields on create and update", () => {
    const { configs } = captureToolRegistry(makeContext());
    expect(Object.keys(configs)).toHaveLength(36);

    for (const name of ["jira_create_issue", "jira_update_issue"]) {
      const config = configs[name];
      expect(config).toBeDefined();
      expect(config?.description).toContain("customFields");
      const schema = config?.inputSchema?.customFields;
      expect(schema).toBeDefined();
      expect(schema?.safeParse({ [EPIC_NAME_FIELD]: "Epic Name" }).success).toBe(true);
      expect(schema?.safeParse(undefined).success).toBe(true);
      expect(schema?.safeParse("not-an-object").success).toBe(false);
    }
  });
});

describe("customFields — jira_create_issue payload", () => {
  it("merges standard fields and customFields into one fields payload", async () => {
    fetchMock.mockResolvedValueOnce(jsonBody(201, { key: "CI-1", id: "10001" }));
    const { handlers } = captureToolRegistry(makeContext());

    const res = await handlers.jira_create_issue!({
      project: "CI",
      issueType: "Epic",
      summary: "Platform epic",
      labels: ["platform"],
      parentKey: "CI-100",
      customFields: {
        [EPIC_NAME_FIELD]: "Epic Name",
        [EPIC_LINK_FIELD]: { id: "10000" },
      },
    });

    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toEqual({
      key: "CI-1",
      id: "10001",
      url: "https://jira.example.com/browse/CI-1",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe("https://jira.example.com/rest/api/2/issue");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body)) as { fields: Record<string, unknown> };
    expect(body.fields).toEqual({
      summary: "Platform epic",
      issuetype: { name: "Epic" },
      project: { key: "CI" },
      labels: ["platform"],
      parent: { key: "CI-100" },
      [EPIC_NAME_FIELD]: "Epic Name",
      [EPIC_LINK_FIELD]: { id: "10000" },
    });
  });

  it("rejects reserved standard keys before any HTTP call", async () => {
    const { handlers } = captureToolRegistry(makeContext());
    const res = await handlers.jira_create_issue!({
      project: "CI",
      issueType: "Epic",
      summary: "Platform epic",
      customFields: { summary: "override attempt", labels: ["x"] },
    });

    expect(res.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    const body = textOf(res) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("INVALID_ARGUMENT");
    expect(body.error.message).toContain("summary");
    expect(body.error.message).toContain("labels");
  });

  it("surfaces Jira 400 field errors including custom field keys", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(400, {
        errorMessages: ["Epic Name is required"],
        errors: { [EPIC_NAME_FIELD]: "Epic Name is required for this project" },
      }),
    );
    const { handlers } = captureToolRegistry(makeContext());
    const res = await handlers.jira_create_issue!({
      project: "CI",
      issueType: "Epic",
      summary: "Platform epic",
    });

    expect(res.isError).toBe(true);
    const body = textOf(res) as {
      error: {
        code: string;
        message: string;
        jiraErrors?: { errorMessages?: string[]; errors?: Record<string, string> };
      };
    };
    expect(body.error.code).toBe("JIRA_400");
    expect(body.error.message).toContain("Epic Name is required");
    expect(body.error.jiraErrors?.errorMessages).toEqual(["Epic Name is required"]);
    expect(body.error.jiraErrors?.errors?.[EPIC_NAME_FIELD]).toBe(
      "Epic Name is required for this project",
    );
  });
});

describe("customFields — jira_update_issue payload and write-verify", () => {
  it("merges customFields into the update payload and verifies every custom key", async () => {
    fetchMock
      .mockResolvedValueOnce(empty(204))
      .mockResolvedValueOnce(
        jsonBody(200, {
          fields: {
            summary: "Updated epic",
            [EPIC_NAME_FIELD]: "Epic Name",
            [EPIC_LINK_FIELD]: { id: "10000", key: "CI-456" },
          },
        }),
      );
    const { handlers } = captureToolRegistry(makeContext());

    const res = await handlers.jira_update_issue!({
      issueKey: "CI-123",
      summary: "Updated epic",
      customFields: {
        [EPIC_NAME_FIELD]: "Epic Name",
        [EPIC_LINK_FIELD]: "CI-456",
      },
    });

    expect(res.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [putUrl, putInit] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(String(putUrl)).toBe("https://jira.example.com/rest/api/2/issue/CI-123");
    expect(putInit.method).toBe("PUT");
    const sent = JSON.parse(String(putInit.body)) as { fields: Record<string, unknown> };
    expect(sent.fields).toEqual({
      summary: "Updated epic",
      [EPIC_NAME_FIELD]: "Epic Name",
      [EPIC_LINK_FIELD]: "CI-456",
    });

    const [getUrl, getInit] = fetchMock.mock.calls[1] as [URL, RequestInit];
    expect(getInit.method ?? "GET").toBe("GET");
    const verifyUrl = new URL(String(getUrl));
    expect(verifyUrl.pathname).toBe("/rest/api/2/issue/CI-123");
    expect(verifyUrl.searchParams.get("fields")).toBe(
      ["summary", EPIC_NAME_FIELD, EPIC_LINK_FIELD].join(","),
    );

    const body = textOf(res) as {
      updated: string[];
      verified: Array<{ key: string; requested: unknown; applied: boolean; note?: string }>;
    };
    expect(body.updated).toEqual(["summary", EPIC_NAME_FIELD, EPIC_LINK_FIELD]);
    expect(body.verified).toEqual([
      { key: "summary", requested: "Updated epic", applied: true },
      { key: EPIC_NAME_FIELD, requested: "Epic Name", applied: true },
      { key: EPIC_LINK_FIELD, requested: "CI-456", applied: true },
    ]);
  });

  it("keeps undecidable custom fields in verified with applied=false", async () => {
    fetchMock
      .mockResolvedValueOnce(empty(204))
      .mockResolvedValueOnce(
        jsonBody(200, { fields: { [EPIC_LINK_FIELD]: { id: "99999" } } }),
      );
    const { handlers } = captureToolRegistry(makeContext());

    const res = await handlers.jira_update_issue!({
      issueKey: "CI-123",
      customFields: { [EPIC_LINK_FIELD]: "CI-456" },
    });
    const body = textOf(res) as {
      verified: Array<{ key: string; requested: unknown; applied: boolean; note?: string }>;
    };
    expect(body.verified).toHaveLength(1);
    expect(body.verified[0]?.key).toBe(EPIC_LINK_FIELD);
    expect(body.verified[0]?.requested).toBe("CI-456");
    expect(body.verified[0]?.applied).toBe(false);
    expect(body.verified[0]?.note).toBeDefined();
  });

  it("rejects reserved standard keys before PUT", async () => {
    const { handlers } = captureToolRegistry(makeContext());
    const res = await handlers.jira_update_issue!({
      issueKey: "CI-123",
      customFields: { summary: "override attempt" },
    });

    expect(res.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    const body = textOf(res) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("INVALID_ARGUMENT");
    expect(body.error.message).toContain("summary");
  });

  it("surfaces Jira 400 field errors on update", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonBody(400, {
        errorMessages: ["Invalid custom field value"],
        errors: { [EPIC_NAME_FIELD]: "Field is required" },
      }),
    );
    const { handlers } = captureToolRegistry(makeContext());
    const res = await handlers.jira_update_issue!({
      issueKey: "CI-123",
      customFields: { [EPIC_NAME_FIELD]: "" },
    });

    expect(res.isError).toBe(true);
    const body = textOf(res) as {
      error: {
        code: string;
        jiraErrors?: { errors?: Record<string, string> };
      };
    };
    expect(body.error.code).toBe("JIRA_400");
    expect(body.error.jiraErrors?.errors?.[EPIC_NAME_FIELD]).toBe("Field is required");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
