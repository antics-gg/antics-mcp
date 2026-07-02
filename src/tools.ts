/**
 * MCP tool implementations as plain async functions over an ApiClient — kept separate from
 * the stdio wiring (server.ts) so they're unit-testable against a real core server without
 * the MCP transport. Each returns `{ text, data }`; the server wraps `text` into MCP content.
 *
 * Keyless principle (PLAN §9): the MCP is useful before login — deploy_game with no project
 * returns an ephemeral URL. Owner-scoped tools (create_project, list_projects) need the CLI's
 * stored token; when it's missing/expired they return an actionable message (run `npx antics-cli
 * login`) instead of throwing, so the agent can relay the fix.
 */

import { ApiError, type ApiClient } from "antics-client";
import { parseImageData } from "./image.js";

export interface ToolResult {
  text: string;
  data: unknown;
}

const LOGIN_HELP =
  "Not logged in (this tool is owner-scoped). Ask the user to run `npx antics-cli login` in a terminal " +
  "(GitHub sign-in), then retry. deploy_game works without login — it returns an ephemeral keyless URL.";

function isAuthError(e: unknown): boolean {
  return e instanceof ApiError && e.status === 401;
}

export async function getDocsTool(client: ApiClient): Promise<ToolResult> {
  // The full SDK API + working examples live in one file (llms.txt), served by the same box
  // that hosts games — so it always matches the SDK version deployed games import.
  const url = `${client.baseUrl}/llms.txt`;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { text: await res.text(), data: { url } };
  } catch (e) {
    return {
      text:
        `Couldn't fetch the API reference from ${url} (${e instanceof Error ? e.message : "error"}). ` +
        `Open ${url} directly — it is the complete antics SDK API in one file.`,
      data: { url, error: true },
    };
  }
}

export async function deployGameTool(
  client: ApiClient,
  args: { html?: string; files?: Record<string, string>; entry?: string; projectId?: string },
): Promise<ToolResult> {
  // Both fields are optional in the schema, so a mis-shaped call can arrive with neither (or
  // both). Deploying "" would return a "playable" URL to a blank page — poison for the agent
  // self-correction loop — so fail with an actionable error instead. (An empty `files` map or
  // whitespace-only `html` counts as absent.)
  const hasFiles = !!args.files && Object.keys(args.files).length > 0;
  const hasHtml = typeof args.html === "string" && args.html.trim().length > 0;
  if (hasFiles && hasHtml) {
    return {
      text:
        "deploy_game got both `html` and `files` — pass exactly one: `html` for a single " +
        "self-contained HTML file, or `files` for a multi-file project (its entry is index.html).",
      data: { error: true },
    };
  }
  if (!hasFiles && !hasHtml) {
    return {
      text:
        "deploy_game needs the game's code. Pass `html` with a full self-contained HTML file, " +
        'or `files` with a path→content map ({ "index.html": "...", "game.js": "..." }). Build ' +
        "the game against the antics SDK first — call get_docs for the API and a working example — then retry.",
      data: { error: true },
    };
  }
  const project = args.projectId ? { project: args.projectId } : {};
  // Prefer a multi-file project when given; fall back to a single HTML file.
  const r = hasFiles
    ? await client.deployProject(args.files!, { ...project, ...(args.entry ? { entry: args.entry } : {}) })
    : await client.deployGame(args.html!, project);
  const what = r.files ? `${r.files} files, ${r.size} bytes` : `${r.size} bytes`;
  // Keyless deploys (no projectId) get an ephemeral 24h link. Surface that plus the upgrade path
  // at the moment of delight, so the user isn't surprised when the link expires and knows how to
  // make it permanent. Keyed deploys are already persistent, so no nudge.
  const keylessNote = args.projectId
    ? ""
    : `\nNote: this is a keyless deploy, so the link stays live for 24h. To make it permanent ` +
      "(plus persistent leaderboards and 16-player rooms), run `npx antics-cli login` and redeploy under a project.";
  return {
    text:
      `Deployed (${what}).\n` +
      `Play / start a session: ${r.playUrl}\n` +
      `It redirects to a /r/<code> URL — share THAT link so others join the same room.` +
      keylessNote,
    data: r,
  };
}

export async function createProjectTool(client: ApiClient, args: { name: string }): Promise<ToolResult> {
  try {
    const r = await client.createProject(args.name);
    return {
      text:
        `Created project "${r.project.name}" (id ${r.project.id}).\n` +
        `publishableKey: ${r.publishableKey}\n` +
        `secretKey (shown once — store it now): ${r.secretKey}`,
      data: r,
    };
  } catch (e) {
    if (isAuthError(e)) return { text: LOGIN_HELP, data: null };
    throw e;
  }
}

export async function getLeaderboardTool(
  client: ApiClient,
  args: { projectId: string; board?: string; limit?: number },
): Promise<ToolResult> {
  const entries = await client.getLeaderboard(args.projectId, args.board, args.limit);
  return {
    text: entries.length
      ? entries.map((e) => `${e.rank}. ${e.name} — ${e.score}`).join("\n")
      : "No scores yet on this board.",
    data: entries,
  };
}

export async function listProjectsTool(client: ApiClient): Promise<ToolResult> {
  try {
    const projects = await client.listProjects();
    return {
      text: projects.length
        ? projects.map((p) => `${p.id}  ${p.name}`).join("\n")
        : "No projects yet. Create one with create_project.",
      data: projects,
    };
  } catch (e) {
    if (isAuthError(e)) return { text: LOGIN_HELP, data: null };
    throw e;
  }
}

/**
 * Brand how a project's room links unfurl: set the title (name), description, and image.
 * Owner-scoped. Image is set by https URL, by uploaded bytes (base64/data: URI), or cleared —
 * at most one of those per call (rejected up front so a confused agent never half-mutates).
 * Meta is applied first, then the image; on a later failure the message says what already
 * applied so the agent can retry just the rest.
 */
export async function setSharePreviewTool(
  client: ApiClient,
  args: {
    projectId: string;
    name?: string;
    description?: string;
    imageUrl?: string;
    imageData?: string;
    clearImage?: boolean;
  },
): Promise<ToolResult> {
  const imageActions = [args.imageUrl !== undefined, args.imageData !== undefined, args.clearImage === true].filter(
    Boolean,
  ).length;
  if (imageActions > 1) {
    return { text: "Pick one image action per call: imageUrl, imageData, or clearImage.", data: null };
  }

  const applied: string[] = [];
  try {
    if (args.name !== undefined || args.description !== undefined) {
      const patch: { name?: string; description?: string | null } = {};
      if (args.name !== undefined) patch.name = args.name;
      if (args.description !== undefined) patch.description = args.description.trim() || null;
      await client.updateProjectMeta(args.projectId, patch);
      if (args.name !== undefined) applied.push("name");
      if (args.description !== undefined) applied.push(patch.description === null ? "cleared description" : "description");
    }

    if (args.imageUrl !== undefined) {
      await client.setProjectOgImageUrl(args.projectId, args.imageUrl);
      applied.push("image (URL)");
    } else if (args.imageData !== undefined) {
      const { bytes, contentType } = parseImageData(args.imageData);
      await client.uploadProjectOgImage(args.projectId, bytes, contentType);
      applied.push("uploaded image");
    } else if (args.clearImage) {
      await client.clearProjectOgImage(args.projectId);
      applied.push("cleared image");
    }
  } catch (e) {
    if (isAuthError(e)) return { text: LOGIN_HELP, data: null };
    const detail = e instanceof ApiError ? (e.hint ?? e.message) : e instanceof Error ? e.message : String(e);
    const note = applied.length ? ` Already applied: ${applied.join(", ")}.` : "";
    return { text: `Share preview update failed: ${detail}${note}`, data: null };
  }

  // Read-back is a separate step — a transient failure here must not be reported as a mutation
  // failure, since the writes already landed.
  try {
    const p = await client.getProject(args.projectId);
    return {
      text:
        (applied.length ? `Updated share preview: ${applied.join(", ")}.` : "No changes requested.") +
        `\nname: ${p.name}` +
        `\ndescription: ${p.ogDescription ?? "(default)"}` +
        `\nimage: ${p.ogImageUrl ?? "(default /og.png)"}`,
      data: p,
    };
  } catch {
    const summary = applied.length ? `Updated share preview: ${applied.join(", ")}.` : "No changes requested.";
    return { text: `${summary} (Couldn't read back the current values.)`, data: null };
  }
}
