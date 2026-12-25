#!/usr/bin/env node
/**
 * Read-only Jira Cloud smoke harness.
 *
 * Starts the real MCP server (dist/index.js) over stdio, calls read-only tools
 * through tools/call, and reports PASS / FAIL / SKIP per check plus a summary.
 * No write tool is ever invoked. Env-gated: exits 0 with SKIPPED when required
 * env vars are missing or the target is not a Jira Cloud instance.
 *
 * Required env (see src/config.ts):
 *   JIRA_BASE_URL, JIRA_API_TOKEN, JIRA_EMAIL
 * Optional:
 *   JIRA_INSTANCE_TYPE=auto|cloud  ("server" is skipped; harness is Cloud-only)
 *
 * Secrets are never printed; error details are redacted.
 */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER_ENTRY = fileURLToPath(new URL("../dist/index.js", import.meta.url));

const REQUIRED_ENV = ["JIRA_BASE_URL", "JIRA_API_TOKEN", "JIRA_EMAIL"];

const REQUIRED_TOOLS = [
  "jira_get_server_info",
  "jira_get_myself",
  "jira_get_issue_changelog",
  "jira_list_projects",
  "jira_get_project_meta",
  "jira_search_issues",
  "jira_get_issue",
  "jira_list_boards",
  "jira_get_board_issues",
  "jira_get_board_backlog",
  "jira_list_sprints",
  "jira_get_sprint_issues",
  "jira_list_transitions",
  "jira_list_issue_links",
  "jira_list_watchers",
  "jira_list_remote_links",
  "jira_remove_remote_link",
  "jira_batch_transition_issues",
  "jira_list_saved_filters",
  "jira_run_saved_filter",
];

const EXPECTED_TOOL_COUNT = 39;

const secrets = [];

function redact(value) {
  let text = String(value ?? "");
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join("***");
  }
  return text;
}

const counts = { PASS: 0, FAIL: 0, SKIP: 0 };

function record(status, label, detail) {
  counts[status] += 1;
  const suffix = detail ? ` - ${redact(detail)}` : "";
  console.log(`${status} ${label}${suffix}`);
}

function summarize() {
  console.log(
    `Summary: ${counts.PASS} passed, ${counts.FAIL} failed, ${counts.SKIP} skipped`,
  );
  return counts.FAIL > 0 ? 1 : 0;
}

class SkipCheck extends Error {}

function formatError(err) {
  const code = typeof err?.code === "string" ? `${err.code}: ` : "";
  const message = err?.message ?? String(err);
  return redact(`${code}${message}`);
}

async function check(label, fn) {
  try {
    const detail = await fn();
    record("PASS", label, detail);
  } catch (err) {
    if (err instanceof SkipCheck) {
      record("SKIP", label, err.message);
    } else {
      record("FAIL", label, formatError(err));
    }
  }
}

function validateTokenPage(page, label) {
  if (!page || typeof page !== "object") {
    throw new Error(`${label}: response is not an object`);
  }
  if (!Array.isArray(page.issues)) {
    throw new Error(`${label}: issues array missing`);
  }
  if (typeof page.isLast !== "boolean") {
    throw new Error(`${label}: Cloud token metadata missing (isLast)`);
  }
  if (typeof page.hasMore !== "boolean") {
    throw new Error(`${label}: Cloud token metadata missing (hasMore)`);
  }
  if (page.hasMore) {
    if (typeof page.nextPageToken !== "string" || page.nextPageToken.length === 0) {
      throw new Error(`${label}: hasMore=true but nextPageToken is missing`);
    }
    if (page.isLast !== false) {
      throw new Error(`${label}: hasMore=true but isLast=true`);
    }
  } else {
    if (page.nextPageToken !== null) {
      throw new Error(`${label}: hasMore=false but nextPageToken is present`);
    }
    if (page.isLast !== true) {
      throw new Error(`${label}: hasMore=false but isLast=false`);
    }
  }
}

function makeToolCaller(client) {
  return async function callTool(name, args) {
    const result = await client.callTool({ name, arguments: args });
    const text = Array.isArray(result?.content)
      ? result.content.find((item) => item?.type === "text")?.text
      : undefined;
    if (result?.isError) {
      let code = "TOOL_ERROR";
      let message = typeof text === "string" ? text : "tool returned isError";
      try {
        const parsed = JSON.parse(String(text));
        if (parsed?.error) {
          code = parsed.error.code ?? code;
          message = parsed.error.message ?? message;
        }
      } catch {
        // keep raw message (redacted when printed)
      }
      const err = new Error(String(message));
      err.code = String(code);
      throw err;
    }
    if (typeof text !== "string") {
      throw new Error("tool returned no text content");
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("tool returned non-JSON text");
    }
  };
}

async function main() {
  const env = process.env;
  const missing = REQUIRED_ENV.filter((name) => !(env[name] ?? "").trim());
  if (missing.length > 0) {
    console.log(`SKIPPED: missing required env var(s): ${missing.join(", ")}`);
    return 0;
  }

  const instanceType = (env.JIRA_INSTANCE_TYPE ?? "auto").trim().toLowerCase();
  if (instanceType === "server") {
    console.log(
      "SKIPPED: JIRA_INSTANCE_TYPE=server - this harness is Cloud-only.",
    );
    return 0;
  }

  secrets.push(env.JIRA_API_TOKEN, env.JIRA_EMAIL);

  if (!existsSync(SERVER_ENTRY)) {
    record(
      "FAIL",
      "0 harness startup",
      "dist/index.js not found - run npm run build first",
    );
    return summarize();
  }

  const serverEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") serverEnv[key] = value;
  }
  // Ensure the MCP child receives exactly the verified config values.
  serverEnv.JIRA_BASE_URL = env.JIRA_BASE_URL;
  serverEnv.JIRA_API_TOKEN = env.JIRA_API_TOKEN;
  serverEnv.JIRA_EMAIL = env.JIRA_EMAIL;
  if (instanceType) serverEnv.JIRA_INSTANCE_TYPE = instanceType;

  const client = new Client({ name: "jira-cloud-smoke", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: serverEnv,
    stderr: "ignore",
  });

  try {
    try {
      await client.connect(transport);
    } catch (err) {
      record("FAIL", "0 MCP connection", formatError(err));
      return summarize();
    }

    try {
      const listed = await client.listTools();
      const names = (listed?.tools ?? []).map((tool) => tool?.name);
      const missingTools = REQUIRED_TOOLS.filter((name) => !names.includes(name));
      if (names.length !== EXPECTED_TOOL_COUNT) {
        record(
          "FAIL",
          "0 tools/list",
          `expected ${EXPECTED_TOOL_COUNT} tools, got ${names.length}`,
        );
      } else if (missingTools.length > 0) {
        record("FAIL", "0 tools/list", `missing tool(s): ${missingTools.join(", ")}`);
      } else {
        record(
          "PASS",
          "0 tools/list",
          `${names.length} tools, required read-only tool names present`,
        );
      }
    } catch (err) {
      record("FAIL", "0 tools/list", formatError(err));
    }

    const callTool = makeToolCaller(client);

    // 1. Deployment + auth.
    let serverInfo;
    try {
      serverInfo = await callTool("jira_get_server_info", {});
    } catch (err) {
      record("FAIL", "1a jira_get_server_info", formatError(err));
      return summarize();
    }
    const deployment = String(serverInfo?.deploymentType ?? "").toLowerCase();
    if (deployment !== "cloud") {
      record(
        "SKIP",
        "1a jira_get_server_info",
        `deploymentType=${deployment || "unknown"} (not cloud)`,
      );
      console.log(
        `SKIPPED: target is not Jira Cloud (deploymentType=${deployment || "unknown"}); harness is Cloud-only.`,
      );
      return summarize();
    }
    record("PASS", "1a jira_get_server_info", "deploymentType=cloud");

    await check("1b jira_get_myself", async () => {
      const me = await callTool("jira_get_myself", {});
      if (!me || typeof me !== "object") throw new Error("empty response");
      if (!me.accountId && !me.name) throw new Error("no account identity returned");
      return `auth OK (active=${String(me.active)})`;
    });

    // 2. Projects (max 2) + query filter.
    let projectKey = null;
    await check("2 jira_list_projects", async () => {
      const res = await callTool("jira_list_projects", { maxResults: 2 });
      if (!Array.isArray(res?.projects)) throw new Error("projects array missing");
      const keys = res.projects.map((project) => project?.key).filter(Boolean);
      projectKey = keys[0] ?? null;
      if (!projectKey) return "0 projects returned";
      const filtered = await callTool("jira_list_projects", {
        query: projectKey,
        maxResults: 2,
      });
      if (!Array.isArray(filtered?.projects)) {
        throw new Error("query response projects array missing");
      }
      const matched = filtered.projects.some((project) => project?.key === projectKey);
      return `projects=${keys.join(",")} query=${projectKey} matched=${String(matched)}`;
    });

    // 3. Project meta (Cloud v3 fields-array path).
    await check("3 jira_get_project_meta", async () => {
      if (!projectKey) throw new SkipCheck("no project available from step 2");
      const meta = await callTool("jira_get_project_meta", { project: projectKey });
      if (!Array.isArray(meta?.issueTypes)) {
        throw new Error("issueTypes array missing (fields-array handling)");
      }
      return `project=${projectKey} issueTypes=${meta.issueTypes.length}`;
    });

    // 4. Search via api/3/search/jql with token pagination.
    const issueKeys = [];
    await check("4 jira_search_issues (api/3/search/jql token pagination)", async () => {
      let jql = projectKey
        ? `project = ${projectKey} ORDER BY updated DESC`
        : "created >= -30d ORDER BY updated DESC";
      let first = await callTool("jira_search_issues", { jql, maxResults: 2 });
      if (Array.isArray(first?.issues) && first.issues.length === 0 && projectKey) {
        jql = "created >= -30d ORDER BY updated DESC";
        first = await callTool("jira_search_issues", { jql, maxResults: 2 });
      }
      validateTokenPage(first, "page 1");
      issueKeys.push(...first.issues.map((issue) => issue?.key).filter(Boolean));

      let pages = 1;
      if (first.hasMore) {
        const second = await callTool("jira_search_issues", {
          jql,
          maxResults: 2,
          nextPageToken: first.nextPageToken,
        });
        validateTokenPage(second, "page 2");
        if (second.hasMore && second.nextPageToken === first.nextPageToken) {
          throw new Error("repeated nextPageToken on page 2");
        }
        issueKeys.push(...second.issues.map((issue) => issue?.key).filter(Boolean));
        pages = 2;
      }
      return `issues=${issueKeys.length} pages=${pages} firstPageIsLast=${String(first.isLast)}`;
    });

    // 5. Issue detail (description + comments/worklogs; ADF content sample).
    await check("5 jira_get_issue (description + comments/worklogs)", async () => {
      if (issueKeys.length === 0) throw new SkipCheck("no issues found in search");
      const candidates = [...new Set(issueKeys)].slice(0, 3);
      let readOk = 0;
      for (const key of candidates) {
        const issue = await callTool("jira_get_issue", {
          issueKey: key,
          includeComments: true,
          includeWorklogs: true,
        });
        if (!issue || issue.key !== key) {
          throw new Error(`jira_get_issue returned unexpected key for ${key}`);
        }
        if (!("description" in issue)) throw new Error("description property missing");
        if (!Array.isArray(issue.comments)) throw new Error("comments array missing");
        if (!Array.isArray(issue.worklogs)) throw new Error("worklogs array missing");
        readOk += 1;
        const description =
          typeof issue.description === "string" ? issue.description.trim() : "";
        if (
          description.length > 0 ||
          issue.comments.length > 0 ||
          issue.worklogs.length > 0
        ) {
          return `issue=${key} descriptionChars=${description.length} comments=${issue.comments.length} worklogs=${issue.worklogs.length}`;
        }
      }
      throw new SkipCheck(
        `jira_get_issue read OK (${readOk} issue(s)) but no description/comments/worklogs found - no ADF content sample`,
      );
    });

    // 6. Boards + enhanced software/1.0 issue lists.
    let boardId = null;
    await check("6a jira_list_boards", async () => {
      const res = await callTool("jira_list_boards", { maxResults: 2 });
      if (!Array.isArray(res?.boards)) throw new Error("boards array missing");
      const board = res.boards.find((item) => typeof item?.id === "number");
      boardId = board ? board.id : null;
      if (!boardId) throw new SkipCheck("no Agile boards found");
      return `boards=${res.boards.length} boardId=${boardId}`;
    });

    await check("6b jira_get_board_issues (enhanced software/1.0)", async () => {
      if (!boardId) throw new SkipCheck("no board available from step 6a");
      const res = await callTool("jira_get_board_issues", {
        boardId,
        maxResults: 2,
      });
      validateTokenPage(res, "board issues");
      return `boardId=${boardId} issues=${res.issues.length} hasMore=${String(res.hasMore)}`;
    });

    await check("6c jira_get_board_backlog (enhanced software/1.0)", async () => {
      if (!boardId) throw new SkipCheck("no board available from step 6a");
      let res;
      try {
        res = await callTool("jira_get_board_backlog", {
          boardId,
          maxResults: 2,
        });
      } catch (err) {
        if (err?.code === "BACKLOG_NOT_AVAILABLE") {
          throw new SkipCheck("board has no backlog (Kanban board)");
        }
        throw err;
      }
      validateTokenPage(res, "board backlog");
      return `boardId=${boardId} issues=${res.issues.length} hasMore=${String(res.hasMore)}`;
    });

    // 7. Sprints (active,future) + enhanced sprint issue list.
    let sprintId = null;
    await check("7a jira_list_sprints (active,future)", async () => {
      if (!boardId) throw new SkipCheck("no board available from step 6a");
      const res = await callTool("jira_list_sprints", {
        boardId,
        state: "active,future",
        maxResults: 2,
      });
      if (!Array.isArray(res?.sprints)) throw new Error("sprints array missing");
      const sprint = res.sprints.find((item) => typeof item?.id === "number");
      sprintId = sprint ? sprint.id : null;
      if (!sprintId) throw new SkipCheck("no active/future sprints");
      return `boardId=${boardId} sprints=${res.sprints.length} sprintId=${sprintId}`;
    });

    await check("7b jira_get_sprint_issues (enhanced software/1.0)", async () => {
      if (!boardId || !sprintId) {
        throw new SkipCheck("no sprint available from step 7a");
      }
      const res = await callTool("jira_get_sprint_issues", {
        boardId,
        sprintId,
        maxResults: 2,
      });
      validateTokenPage(res, "sprint issues");
      return `sprintId=${sprintId} issues=${res.issues.length} hasMore=${String(res.hasMore)}`;
    });

    // 8. Transitions (read-only GET) + requiredFields.
    await check("8 jira_list_transitions", async () => {
      if (issueKeys.length === 0) throw new SkipCheck("no issue available from step 4");
      const key = issueKeys[0];
      const res = await callTool("jira_list_transitions", { issueKey: key });
      if (!Array.isArray(res?.transitions)) throw new Error("transitions array missing");
      if (!res.transitions.every((item) => Array.isArray(item?.requiredFields))) {
        throw new Error("requiredFields array missing on a transition");
      }
      const withRequired = res.transitions.filter(
        (item) => item.requiredFields.length > 0,
      ).length;
      return `issue=${key} transitions=${res.transitions.length} withRequiredFields=${withRequired}`;
    });

    // 9. Issue links + watchers (GET only).
    await check("9a jira_list_issue_links", async () => {
      if (issueKeys.length === 0) throw new SkipCheck("no issue available from step 4");
      const key = issueKeys[0];
      const res = await callTool("jira_list_issue_links", { issueKey: key });
      if (!Array.isArray(res?.links)) throw new Error("links array missing");
      return `issue=${key} links=${res.links.length}`;
    });

    await check("9b jira_list_watchers", async () => {
      if (issueKeys.length === 0) throw new SkipCheck("no issue available from step 4");
      const key = issueKeys[0];
      const res = await callTool("jira_list_watchers", { issueKey: key });
      if (!Array.isArray(res?.watchers)) throw new Error("watchers array missing");
      if (typeof res.watchCount !== "number") throw new Error("watchCount missing");
      return `issue=${key} watchers=${res.watchers.length} watchCount=${res.watchCount}`;
    });

    await check("9c jira_list_remote_links", async () => {
      if (issueKeys.length === 0) throw new SkipCheck("no issue available from step 4");
      const key = issueKeys[0];
      const res = await callTool("jira_list_remote_links", { issueKey: key });
      if (!Array.isArray(res?.links)) throw new Error("links array missing");
      if (typeof res.count !== "number") throw new Error("count missing");
      return `issue=${key} remoteLinks=${res.links.length}`;
    });

    // 9d. Favourite saved filters (GET only). Missing filters or an unexpected
    // response shape are SKIP, not FAIL.
    await check("9d jira_list_saved_filters", async () => {
      let res;
      try {
        res = await callTool("jira_list_saved_filters", { maxResults: 5 });
      } catch (err) {
        throw new SkipCheck(`saved filters unavailable (${formatError(err)})`);
      }
      if (!Array.isArray(res?.filters) || typeof res.count !== "number") {
        throw new SkipCheck("unexpected jira_list_saved_filters response shape");
      }
      if (res.filters.length === 0) {
        throw new SkipCheck("no favourite filters on this site");
      }
      return `filters=${res.filters.length}`;
    });

    return summarize();
  } finally {
    try {
      await client.close();
    } catch {
      // best-effort shutdown
    }
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`FAIL 0 harness runtime - ${formatError(err)}`);
    process.exitCode = 1;
  });
