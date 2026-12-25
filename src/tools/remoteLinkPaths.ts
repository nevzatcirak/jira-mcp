import type { DeploymentType } from "../client/InstanceProfile.js";

/**
 * Single place that builds remote-link REST paths:
 *   /rest/api/{2|3}/issue/{issueKey}/remotelink[/{linkId}]
 */
export function remoteLinkPath(
  apiVersion: "2" | "3",
  issueKey: string,
  linkId?: string | number,
): string {
  const base = `api/${apiVersion}/issue/${encodeURIComponent(issueKey)}/remotelink`;
  if (linkId === undefined) return base;
  return `${base}/${encodeURIComponent(String(linkId))}`;
}

/** Cloud uses REST v3, Server/DC uses REST v2. */
export function remoteLinkApiVersion(type: DeploymentType): "2" | "3" {
  return type === "cloud" ? "3" : "2";
}
