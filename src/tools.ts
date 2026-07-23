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
import { tryLocalCapture } from "./local-capture.js";

export interface ToolResult {
  text: string;
  data: unknown;
  /** Base64 PNG screenshots to attach as MCP image blocks (verify_game). */
  images?: string[];
}

const LOGIN_HELP =
  "Not logged in (this tool is owner-scoped). Ask the user to run `npx antics-cli login` in a terminal " +
  "(GitHub sign-in), then retry. deploy_game works without login — it returns an ephemeral keyless URL.";

function isAuthError(e: unknown): boolean {
  return e instanceof ApiError && e.status === 401;
}

export async function getDocsTool(client: ApiClient, args: { topic?: "sim" } = {}): Promise<ToolResult> {
  // The full SDK API + working examples live in one file (llms.txt; the sim tier's
  // authoring contract in llms-sim.txt), served by the same box that hosts games — so
  // docs always match the SDK version deployed games import.
  const url = `${client.baseUrl}${args.topic === "sim" ? "/llms-sim.txt" : "/llms.txt"}`;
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
    : `\nNote: this is a keyless deploy, so the link stays live for 24h AND is pinned to these exact bytes — ` +
      `redeploying produces a NEW link, so anyone holding the old one keeps playing the old build. To make it ` +
      `permanent and updatable (plus persistent leaderboards and 16-player rooms), run \`npx antics-cli login\` ` +
      "and redeploy under a project.";
  // The share link, when there is one, is the headline: it follows the project's latest
  // deploy, so the creator can post it once and keep improving the game.
  const shareLine = r.shareUrl
    ? `SHARE this link: ${r.shareUrl}\n` +
      `  It always starts a room on your LATEST deploy — update the game and everyone holding it gets the new build.\n` +
      `  Give the user THIS url for posting publicly; ${r.playUrl} is pinned to the bytes you just deployed.\n`
    : `Play / start a session: ${r.playUrl}\n`;
  return {
    text:
      `Deployed (${what}).\n` +
      shareLine +
      `Either link redirects to a /r/<code> URL — share THAT to put specific people in the same room.\n` +
      (r.tier === "sim"
        ? `Deploy hash: ${r.hash} — this is a SIM deploy: verify with probe_sim { hash: "${r.hash}" } (fastest) or ` +
          `verify_game { hash: "${r.hash}" }; both run your logic on the platform's CPU and need Pro (get_account to check).`
        : `Deploy hash: ${r.hash} — verify it headlessly with verify_game { hash: "${r.hash}" } ` +
          `(screenshot + live state probes; no browser needed on your side; free for classic deploys).`) +
      (r.shareUrl ? `\nNext: set_share_preview brands how the share link unfurls in chats (title, blurb, image).` : "") +
      keylessNote,
    data: r,
  };
}

/**
 * Headless verification capture (PLAN-AUTH §7b): screenshot + readState probes + per-tick
 * traces + scripted input + console output, against a REAL room under a virtual clock.
 */
export async function verifyGameTool(
  client: ApiClient,
  args: {
    hash?: string;
    room?: string;
    screenshot?: boolean;
    advanceSeconds?: number;
    readState?: string[];
    traceSeries?: boolean;
    screenshotAtMs?: number[];
    sandbox?: boolean;
    input?: { keys?: string[]; pointer?: boolean | { x?: number; y?: number }; sequence?: Array<{ keys?: string[]; ms: number; click?: boolean | { x?: number; y?: number } }> };
    inputs?: Array<{ keys?: string[]; pointer?: boolean | { x?: number; y?: number }; sequence?: Array<{ keys?: string[]; ms: number; click?: boolean | { x?: number; y?: number } }> } | undefined>;
    players?: number;
    settleMs?: number;
    simulateLatencyMs?: number;
    simulateLatencyTicks?: number;
    urlParams?: Record<string, string> | Array<Record<string, string> | undefined>;
  },
): Promise<ToolResult> {
  if (!args.hash && !args.room) {
    return {
      text:
        "verify_game needs a target: pass `hash` (the deploy hash from deploy_game — verifies a fresh room) " +
        "or `room` (a live /r/<code> room code to inspect).",
      data: { error: true },
    };
  }
  try {
    // Local browser FIRST: this process already runs on the user's machine, so capturing
    // here costs the platform nothing and scales with users. The server path is the
    // fallback for agents that cannot run a browser (chat/sandboxed hosts, hosted MCP).
    // Both run the SAME capture module (antics-harness), so results are identical.
    let r;
    let pathNote = "";
    try {
      const local = await tryLocalCapture(client, args);
      if (local.result) r = local.result;
      else pathNote = ` (captured on the server — ${local.fellBack})`;
    } catch (localErr) {
      pathNote = ` (captured on the server — local capture failed: ${(localErr as Error).message})`;
    }
    if (!r) r = await client.verifyGame(args);
    const lines: string[] = [`Verified room ${r.roomCode} (${r.players.length} player page${r.players.length > 1 ? "s" : ""})${pathNote}.`];
    r.players.forEach((p, i) => {
      const label = r.players.length > 1 ? `Player ${i + 1}: ` : "";
      if (p.breadcrumb) lines.push(`${label}${p.breadcrumb}`);
      if (p.state && Object.keys(p.state).length) {
        lines.push(`${label}state: ${JSON.stringify(p.state)}`);
      }
      if (p.trace && Object.keys(p.trace).length) {
        const rows = Object.entries(p.trace)
          .map(([path, t]) => `  ${path}: min=${t.min} max=${t.max} first=${t.first} last=${t.last} (${t.samples} ticks)`)
          .join("\n");
        lines.push(`${label}trace (per-tick over the advance window):\n${rows}`);
      }
      if (p.series && Object.keys(p.series).length) {
        const n = Object.keys(p.series).length;
        const pts = Object.values(p.series)[0]?.v.length ?? 0;
        lines.push(`${label}series: ${n} path(s) × ~${pts} sampled points — full {t, v} arrays ride the structured result (players[${i}].series).`);
      }
      if (p.consoleErrors.length) {
        lines.push(`${label}console ERRORS (${p.consoleErrors.length}):\n  ${p.consoleErrors.slice(0, 8).join("\n  ")}`);
      }
      if (p.consoleLogs.length) {
        lines.push(`${label}console tail:\n  ${p.consoleLogs.slice(-10).join("\n  ")}`);
      }
    });
    lines.push(r.note);
    const images = [
      ...r.players.flatMap((p) => (p.screenshots ?? []).map((sh) => sh.base64)),
      ...r.players.map((p) => p.screenshotBase64).filter((s): s is string => !!s),
    ];
    return { text: lines.join("\n"), data: r, ...(images.length ? { images } : {}) };
  } catch (err) {
    if (err instanceof ApiError) {
      return { text: `verify_game failed: ${err.message}${err.hint ? ` — ${err.hint}` : ""}`, data: { error: true } };
    }
    throw err;
  }
}

/**
 * Browser-free sim probe (PLAN-AUTH §7a): pump a deployed sim.js in the server sandbox
 * with virtual players and per-tick traces. The workhorse of the probe→fix→probe loop —
 * cheaper and more deterministic than verify_game, no browser anywhere.
 */
export async function probeSimTool(
  client: ApiClient,
  args: {
    hash: string;
    seconds?: number;
    readState?: string[];
    traceSeries?: boolean;
    traceInputs?: boolean;
    players?: Array<{ id: string; joinAtSecond?: number; program?: Array<{ forSeconds: number; input: unknown; until?: Record<string, string> }> }>;
    seed?: number;
    viewAs?: string;
  },
): Promise<ToolResult> {
  try {
    const r = await client.probeSim(args);
    const lines: string[] = [
      `Probed ${r.seconds}s (${r.ticks} ticks at ${r.tickHz}Hz) — deterministic, no browser. schema ${r.schemaHash.slice(0, 8)}.`,
    ];
    if (Object.keys(r.state).length) lines.push(`final state: ${JSON.stringify(r.state)}`);
    if (Object.keys(r.trace).length) {
      const rows = Object.entries(r.trace)
        .map(([path, t]) => `  ${path}: min=${t.min} max=${t.max} first=${t.first} last=${t.last} (${t.samples} ticks)`)
        .join("\n");
      lines.push(`trace (per-tick over the whole run):\n${rows}`);
    }
    if (r.series && Object.keys(r.series).length) {
      const n = Object.keys(r.series).length;
      const pts = Object.values(r.series)[0]?.v.length ?? 0;
      lines.push(`series: ${n} path(s) × ~${pts} sampled points — full {t, v} arrays ride the structured result (series).`);
    }
    if (r.appliedInputs && Object.keys(r.appliedInputs).length) {
      const ids = Object.keys(r.appliedInputs);
      const trunc = ids.some((id) => r.appliedInputs![id]!.truncated) ? " (truncated — run was longer than the echo cap)" : "";
      lines.push(
        `appliedInputs: per-tick applied input for ${ids.length} player(s) [${ids.join(", ")}]${trunc} — ` +
          `applied[k] is the input at tick k+1 (null = none, { input, held: true } = last input held). Full arrays in the structured result (appliedInputs).`,
      );
    }
    if (r.programs && Object.keys(r.programs).length) {
      const rows = Object.entries(r.programs)
        .map(
          ([id, phases]) =>
            `  ${id}: ` +
            phases
              .map((ph) => `phase ${ph.phase} ${ph.endedBy}${ph.atTick !== null ? ` @tick ${ph.atTick}` : ""}${ph.until ? ` (${ph.until})` : ""}`)
              .join("; "),
        )
        .join("\n");
      lines.push(`programs (why each phase ended — "predicate" = its until HELD at that tick, "timeout" = the forSeconds ceiling expired without it, a whiff):\n${rows}`);
    }
    if (r.simErrors.length) lines.push(`sim errors (non-fatal ticks):\n  ${r.simErrors.slice(0, 8).join("\n  ")}`);
    if (r.warnings.length) lines.push(`WARNINGS:\n  ${r.warnings.join("\n  ")}`);
    lines.push(r.note);
    return { text: lines.join("\n"), data: r };
  } catch (err) {
    if (err instanceof ApiError) {
      return { text: `probe_sim failed: ${err.message}${err.hint ? ` — ${err.hint}` : ""}`, data: { error: true } };
    }
    throw err;
  }
}

export async function createProjectTool(client: ApiClient, args: { name: string }): Promise<ToolResult> {
  try {
    const r = await client.createProject(args.name);
    return {
      text:
        `Created project "${r.project.name}" (id ${r.project.id}).\n` +
        `publishableKey: ${r.publishableKey}\n` +
        `secretKey (shown once — store it now): ${r.secretKey}\n` +
        `Next: deploy_game with projectId "${r.project.id}" — the result then carries shareUrl, the permanent ` +
        `link that always serves the latest deploy. Hand the user THAT link for sharing.`,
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
    about?: string;
    rules?: string;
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
    if (args.name !== undefined || args.description !== undefined || args.about !== undefined || args.rules !== undefined) {
      const patch: { name?: string; description?: string | null; about?: string | null; rules?: string | null } = {};
      if (args.name !== undefined) patch.name = args.name;
      if (args.description !== undefined) patch.description = args.description.trim() || null;
      if (args.about !== undefined) patch.about = args.about.trim() || null;
      if (args.rules !== undefined) patch.rules = args.rules.trim() || null;
      await client.updateProjectMeta(args.projectId, patch);
      if (args.name !== undefined) applied.push("name");
      if (args.description !== undefined) applied.push(patch.description === null ? "cleared description" : "description");
      if (args.about !== undefined) applied.push(patch.about === null ? "cleared about" : "about");
      if (args.rules !== undefined) applied.push(patch.rules === null ? "cleared rules" : "rules");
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

/**
 * What plan is this caller on, and what does it meter? Answers the question an agent
 * otherwise discovers the hard way — when a sim room is denied mid-build.
 */
export async function getAccountTool(client: ApiClient): Promise<ToolResult> {
  try {
    const u = await client.getUsage();
    const sim = u.metered.simRooms;
    const lines = [
      `Plan: ${u.plan}${u.authenticated ? "" : " (not logged in — keyless allowances shown; `npx antics-cli login` for your account's)"}.`,
      sim.limit > 0
        ? `Sim tier (server-authoritative, sim.js): ${sim.limit} concurrent sim room${sim.limit === 1 ? "" : "s"} on this plan, ${sim.inUse} in use right now.`
        : "Sim tier (server-authoritative, sim.js): NOT INCLUDED on this plan — it is a paid feature (your game logic runs on our CPU). " +
          "You CAN still write and deploy a sim game (the deploy smoke validates it and reports errors), but running it server-side — live rooms, probe_sim, and sim captures — needs Pro.",
      `Classic tier (no sim.js): UNLIMITED on every plan. ${u.unmetered.classicRooms.note}`,
    ];
    if (u.deniedLast24h) lines.push(`Heads up: ${u.deniedLast24h} player join(s) were turned away by plan caps in the last 24h.`);
    if (u.simDeniedLast24h) lines.push(`You attempted the sim tier ${u.simDeniedLast24h} time(s) in the last 24h and were refused by the plan.`);
    lines.push(
      sim.limit > 0
        ? "Building guidance: deploying is never blocked, and probe_sim/verify_game are yours to use — the plan meters how many sim rooms run AT ONCE."
        : (u.metered.simRooms as { upgradeable?: boolean }).upgradeable === false
          ? "Building guidance: BUILD CLASSIC. Pro is waitlist-only right now — there is no self-service upgrade — so this user cannot get sim access today even if they want to pay. " +
            "Tell them the sim tier exists and needs Pro access, then build the game on the classic tier so they have something that runs."
          : "Building guidance: if the user is not on Pro, build on the CLASSIC tier unless they specifically want server authority " +
            "(cheat-proof scores, authoritative physics) and are willing to upgrade. Say so up front rather than shipping a game they can neither verify nor run.",
    );
    return { text: lines.join("\n"), data: u };
  } catch (err) {
    if (err instanceof ApiError) {
      return { text: `get_account failed: ${err.message}${err.hint ? ` — ${err.hint}` : ""}`, data: { error: true } };
    }
    throw err;
  }
}
