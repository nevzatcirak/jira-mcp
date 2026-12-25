import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../scripts/cloud-smoke.mjs", import.meta.url));

function runWithoutJiraEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && !key.startsWith("JIRA_")) {
      env[key] = value;
    }
  }
  Object.assign(env, extra);
  return spawnSync(process.execPath, [scriptPath], {
    env,
    encoding: "utf8",
    timeout: 15000,
  });
}

describe("cloud-smoke env gate", () => {
  it("exits 0 with SKIPPED when required Jira env vars are missing", () => {
    const res = runWithoutJiraEnv();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("SKIPPED");
    expect(res.stdout).toContain("JIRA_BASE_URL");
    expect(res.stderr).toBe("");
  });

  it("skips without network when JIRA_INSTANCE_TYPE=server and never prints the token", () => {
    const token = "unit-test-secret-token-value";
    const res = runWithoutJiraEnv({
      JIRA_INSTANCE_TYPE: "server",
      JIRA_BASE_URL: "https://jira.example.invalid",
      JIRA_API_TOKEN: token,
      JIRA_EMAIL: "smoke@example.invalid",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("SKIPPED");
    expect(res.stdout + res.stderr).not.toContain(token);
  });
});
