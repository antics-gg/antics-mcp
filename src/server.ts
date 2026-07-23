#!/usr/bin/env node
/**
 * antics MCP server (stdio). Thin wrapper that exposes the 4 tools over the Model Context
 * Protocol so an agent can generate → deploy → get a playable URL in one conversation
 * (PLAN §9). The tool logic lives in ./tools (testable); this file is just the wiring.
 *
 * Reads the CLI's stored credentials; absent → keyless mode (still useful, per PLAN).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ApiClient, loadCredentials } from "antics-client";
import {
  createProjectTool,
  deployGameTool,
  getDocsTool,
  getLeaderboardTool,
  listProjectsTool,
  setSharePreviewTool,
  verifyGameTool,
  probeSimTool,
  getAccountTool,
  type ToolResult,
} from "./tools.js";

const wrap = (r: ToolResult) => ({
  content: [
    { type: "text" as const, text: r.text },
    ...(r.images ?? []).map((data) => ({ type: "image" as const, data, mimeType: "image/png" as const })),
  ],
});

// Shown to the agent on connect, so it builds against the real SDK instead of probing the
// platform or inventing an API (the common failure mode without this).
const INSTRUCTIONS = `antics deploys a web game — a single self-contained HTML file OR a multi-file project — as a LIVE multiplayer web game with rooms, real-time state sync, and leaderboards.

Flow: build the game against the antics browser SDK, then call deploy_game. For a one-file game pass it as \`html\`; for a real project (HTML + JS + CSS + assets) pass \`files\` (a path -> content map; binary assets as data: URIs; entry is index.html). You get back a /r/<code> link to share; opening it on two devices plays together.
LINKS: a keyless deploy's links die after 24h AND are pinned to those exact bytes — every redeploy is a new URL, so a link the user posts publicly goes stale on the first update. If the user is logged in (or willing to run \`npx antics-cli login\`), RECOMMEND deploying under a project (create_project, then pass projectId): the result then carries \`shareUrl\` (/p/<slug>) — a PERMANENT link that always serves the latest deploy, so they post once and keep shipping updates. Tell the user which link is which; hand them shareUrl for sharing.

Before writing anything non-trivial, call get_docs — it returns the complete SDK API plus working examples. The essentials:
- Import same-origin (the platform serves it): import { joinRoom } from "/sdk/v1.js"
- const room = await joinRoom({})  // zero-config when hosted by antics: it auto-detects the server and room code
- Shared, host-authoritative state: room.setState({...}) / room.onState((state, from) => {})  // only the host may write it; gate with room.isHost
- Per-player state: room.me.setState({...}) / room.onPlayerState((player, state) => {})
- Events: room.send(type, payload) / room.on(type, (payload, from) => {})
- Leaderboard: await room.submitScore(n)
After deploying under a project, call set_share_preview to brand how its room links unfurl — set the title (name), description, and image (an https URL or uploaded image bytes) — and to fill the game's public world page: write about (what the game is) and rules (how to play) for every game.
VERIFY WITHOUT A BROWSER: after deploy_game, call verify_game with the returned hash — it runs the game headlessly on the server (screenshot + live state probes via readState paths like "state.score" / "player.self.x", fast-forward with per-tick numeric traces, scripted key/pointer input, console output). Iterate on the numbers, not on screenshots: readState/trace catch bugs a final frame hides. Two-player sync check: verify_game { players: 2 } — per-page inputs: [{...}, {...}] lets both pages act.
SIM TIER (server-authoritative netcode, cheat-proof scores): ship a pure sim.js alongside index.html in the files map — export { schema, init, simulate(state, inputs, dt) } (+ optional onJoin/onLeave/score, and view(state, playerId) for hidden-information games — each player then receives only what their view returns) — and the platform runs ALL game logic server-side with client prediction handled for you: the client just calls room.sim.setInput({...}) and draws every frame from room.sim.renderState(). deploy_game's result says which tier the deploy landed in. Choose it for real-time movement/physics or validated leaderboards; classic host-authoritative stays the zero-config default. PLAN: the sim tier needs Pro — your logic runs on our CPU, whether a room is playing it or probe_sim/verify_game is. Writing and deploying a sim.js is free on any plan (the deploy smoke still validates it and reports errors), but RUNNING one server-side — live rooms, probe_sim, sim captures — needs Pro. The classic tier stays unlimited, verify_game included. Call get_account BEFORE choosing this tier — Pro is currently WAITLIST-ONLY, so a user who isn't already on it cannot upgrade today; if get_account reports 0 sim rooms, build classic and say so up front rather than shipping a game they can neither verify nor run.
For sim deploys, probe_sim is the FASTEST loop: it pumps sim.js server-side with scripted virtual players and per-tick traces — deterministic, no browser. Both it and sim captures run on our CPU, so both need Pro. Use verify_game for pixels, input feel, and 2-browser sync; probe_sim for logic.
Do NOT fetch the SDK source or invent a different API — call get_docs and follow it.`;

async function main(): Promise<void> {
  const creds = await loadCredentials();
  const client = new ApiClient({
    clientName: "mcp",
    ...(creds.baseUrl ? { baseUrl: creds.baseUrl } : {}),
    ...(creds.token ? { token: creds.token } : {}),
  });

  const server = new McpServer({ name: "antics", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.tool(
    "get_docs",
    "Get the complete antics SDK API reference + working examples (llms.txt). Call this BEFORE writing a game so it integrates correctly in one shot. Pass topic:'sim' for the SERVER-AUTHORITATIVE tier's authoring contract (sim.js: schema/init/simulate, prediction via room.sim, physics/CDN imports, probe_sim workflow) — read it before writing any sim-tier game.",
    { topic: z.enum(["sim"]).optional().describe("Omit for the classic-tier SDK reference; 'sim' for the sim-tier (sim.js) authoring contract.") },
    async (args) => wrap(await getDocsTool(client, args)),
  );

  server.tool(
    "deploy_game",
    "Deploy a game and get a playable multiplayer URL (keyless if no projectId). Pass a single HTML file as `html`, OR a multi-file project as `files` (a path -> content map, e.g. index.html + game.js + styles.css; binary assets as data: URIs). Write the game against the antics SDK first — call get_docs if you haven't.",
    {
      html: z.string().optional().describe("The full HTML of a single-file game."),
      files: z
        .record(z.string())
        .optional()
        .describe('Multi-file project: { "index.html": "...", "game.js": "...", "styles.css": "..." }. Entry is index.html unless `entry` is set.'),
      entry: z.string().optional().describe("Entry file path when it is not index.html."),
      projectId: z.string().optional(),
    },
    async (args) => wrap(await deployGameTool(client, args)),
  );

  server.tool(
    "create_project",
    "Create a project; returns its id, publishable key (pk_), and secret key (sk_, shown once). Deploying under a project (pass projectId to deploy_game) gets the user: a PERMANENT /p/<slug> share link that follows their latest deploy, persistent leaderboards, 16-player rooms, and links that never expire. Recommend it whenever the user wants to share their game beyond a quick session. Requires login (\`npx antics-cli login\`).",
    { name: z.string() },
    async (args) => wrap(await createProjectTool(client, args)),
  );

  server.tool(
    "get_leaderboard",
    "Read a project's leaderboard (top scores).",
    { projectId: z.string(), board: z.string().optional(), limit: z.number().optional() },
    async (args) => wrap(await getLeaderboardTool(client, args)),
  );

  server.tool("list_projects", "List your projects (requires login).", {}, async () =>
    wrap(await listProjectsTool(client)),
  );

  const inputSpecSchema = z.object({
    keys: z.array(z.string()).optional().describe("Keys held through the window ('w','space','up','ArrowLeft'…)."),
    pointer: z.union([z.boolean(), z.object({ x: z.number().optional(), y: z.number().optional() })]).optional().describe("HOLD a pointer press on the canvas through the capture. true = centre; {x, y} = canvas-relative pixels."),
    sequence: z
      .array(
        z.object({
          keys: z.array(z.string()).optional(),
          ms: z.number(),
          click: z.union([z.boolean(), z.object({ x: z.number().optional(), y: z.number().optional() })]).optional().describe("Fire ONE full click (down+up) at canvas-relative {x, y} at the START of this phase — script multiple positioned clicks (tower placement, board games) as a sequence of click phases. true = centre."),
        }),
      )
      .optional()
      .describe("Timed phases (virtual ms); keys shared between consecutive phases stay held; click fires a positioned click at phase start."),
  });

  server.tool(
    "verify_game",
    "See and MEASURE a deployed game without a browser: runs it headlessly on the server in a real room and returns a screenshot, console output, and — the reliable signal — live numeric probes of its synced state. Use after every deploy_game and to diagnose any reported bug. `readState` paths ('state.score', 'player.self.x', 'player.<id>.y') read the SDK's live state at capture; with `advanceSeconds` (a virtual clock that fast-forwards far faster than realtime — painting is skipped during the advance while ALL your JS still runs; heavy per-frame LOGIC still slows it, and the capture has a ~30s+0.5s/sec wall budget) each numeric path also gets a per-tick min/max/first/last trace, which catches transients a final frame hides (a jump's apex, a value spiking). Drive input with timed key phases; `players: 2` opens two pages in the SAME room to verify cross-client sync — `input` drives page 0, and per-page `inputs: [{...}, {...}]` lets BOTH pages act (their sequences run concurrently on the one shared clock). Prefer probes over eyeballing pixels. Free and unlimited for CLASSIC games; against a SIM (sim.js) deploy it runs your logic on our CPU and needs Pro, same as probe_sim.",
    {
      hash: z.string().optional().describe("Deployment hash from deploy_game — verifies a fresh room (sim deployments run in deterministic lockstep)."),
      room: z.string().optional().describe("Live room code to inspect instead of minting a fresh room."),
      readState: z.array(z.string()).optional().describe('Paths: "state.<key…>" or "player.<id|self>.<key…>"; in SIM rooms also "sim.<schema path>" (predicted state) and "render.<schema path>" (the smoothed view a correct game draws — use for motion/overshoot checks). "self" works as a player-id segment. Bad paths return the valid options.'),
      advanceSeconds: z.number().optional().describe("Fast-forward this many game-seconds on a virtual clock (fast in wall time; capped at 300), tracing readState per tick."),
      traceSeries: z.boolean().optional().describe("Also return the actual sampled time series per numeric readState path — parallel {t, v} arrays (virtual ms, value; <=600 points, uniformly thinned). The trace aggregates answer 'did it ever'; the series answers 'WHEN exactly' (where a run died, when a phase flipped)."),
      screenshotAtMs: z.array(z.number()).optional().describe("Mid-capture screenshots at these VIRTUAL ms stamps (<=8; same clock as the response's virtualMs — settle counts). Action shots mid-flight without timing the whole capture to end there; each lands within a frame or two, under players[i].screenshots."),
      sandbox: z.boolean().optional().describe("Score-safe verification: the capture room ranks submitScore calls on its own throwaway local board and never writes the project leaderboard — use when iterating on a game whose share link is already public. Fresh rooms only (with `hash`, not `room`)."),
      input: inputSpecSchema.optional().describe("Scripted input for page 0 (the single-page shorthand)."),
      inputs: z
        .array(inputSpecSchema)
        .optional()
        .describe("Per-page input for players: 2 — inputs[0] drives page 0, inputs[1] page 1 (page 0 falls back to `input`). Sequences run CONCURRENTLY on the one shared virtual clock, so two-player interactions (chase, collide, rally) are scriptable."),
      players: z.number().optional().describe("1 (default) or 2 — two pages in one room for sync verification."),
      screenshot: z.boolean().optional().describe("Default true. Set false to skip the image (faster, probes only)."),
      urlParams: z
        .union([z.record(z.string()), z.array(z.record(z.string()))])
        .optional()
        .describe('Extra query params for the page under test, e.g. { "seed": "42" } — make runs DETERMINISTIC if your game reads them (Math.random varies per run otherwise). A single object applies to every page; an ARRAY (one object per page, like `inputs`) gives each page its own — [{ name: "A", team: "red" }, { name: "B", team: "blue" }] with players: 2. Array length must match players.'),
      settleMs: z.number().optional().describe("Virtual boot budget before probing (default 3000)."),
      simulateLatencyMs: z.number().optional().describe("SIM rooms (fresh-minted via hash only): one-way network latency to simulate, in ms — verifies netcode feel honestly (prediction responsiveness, remote smoothing/no-overshoot). Converted to whole sim ticks."),
      simulateLatencyTicks: z.number().optional().describe("Same as simulateLatencyMs but exact, in sim ticks."),
    },
    async (args) => wrap(await verifyGameTool(client, args)),
  );

  server.tool(
    "probe_sim",
    "The FASTEST way to verify sim-tier game logic: pumps a deployed sim.js in the server sandbox with scripted VIRTUAL players — no browser anywhere, deterministic (same seed ⇒ identical run). REQUIRES PRO (it runs your game logic on our CPU, like a live sim room); free/anonymous callers get PLAN_REQUIRED — call get_account first. Returns final values plus per-tick min/max/first/last traces for every numeric path: transients (a ball tunnelling through a paddle, a spike, an overshoot) show in min/max even when the final state looks clean. Drive multi-player interaction logic (collision, scoring, turn order) by giving each virtual player an input program. Prefer this over verify_game for logic iteration; use verify_game for rendering, real input feel, and 2-browser sync.",
    {
      hash: z.string().describe("Deployment hash of a SIM-tier deploy (from deploy_game — its sim.js is what gets pumped)."),
      seconds: z.number().optional().describe("Sim-seconds to pump (default 5, capped at 300; wall-clock fast)."),
      readState: z.array(z.string()).optional().describe('Schema paths: "ball.x", "players.p1.score", wildcard "players.*.score" traces every id. Bad paths return the full valid-path roster.'),
      traceSeries: z.boolean().optional().describe("Also return the per-tick time series per numeric path — parallel {t, v} arrays (t in sim-ms; <=600 points, uniformly thinned). 'When exactly did the phase flip' in one call instead of bisecting."),
      traceInputs: z.boolean().optional().describe("Also echo, per virtual player, WHICH input the runner applied each tick — appliedInputs[id].applied[k] is the input at tick k+1 (null = none, { input, held: true } = the last program input HELD after it ended). Debugs choreography: proves phase 1's input drove the early ticks and phase 2 the later ones. Opt-in (grows the response); capped at the first 600 ticks."),
      players: z
        .array(
          z.object({
            id: z.string().describe("Virtual player id — becomes players.<id> via onJoin."),
            joinAtSecond: z.number().optional().describe("When they join (default 0 = before tick 0)."),
            program: z
              .array(
                z.object({
                  forSeconds: z.number(),
                  input: z.unknown(),
                  until: z
                    .record(z.string())
                    .optional()
                    .describe(
                      'End the phase EARLY the tick this predicate first holds (evaluated server-side per tick against post-tick state): exactly ONE schema path mapped to one comparison "<op><value>" (ops > >= < <= == !=) — e.g. { "players.striker.x": ">=360" } or { "phase": "==playing" }. forSeconds becomes the timeout CEILING, and the result\'s `programs` marks each phase "predicate" (hit) vs "timeout" (whiff). "Walk until in range, then attack" with no duration bisection.',
                    ),
                }),
              )
              .optional()
              .describe("Input phases in order; the LAST input holds afterwards (level-state). A phase may carry `until` to end the moment a state predicate holds. Omit for an idle spectator."),
          }),
        )
        .optional()
        .describe("Virtual players (up to 8) — verify 2-player logic with zero browsers."),
      seed: z.number().optional().describe("Math.random seed (default 1). Same seed ⇒ bit-identical run; vary to explore."),
      viewAs: z.string().optional().describe("Probe AS this player id: readState resolves through the sim's view(state, playerId) export — verify a hidden-information game hides what it should. Requires a view() export."),
    },
    async (args) => wrap(await probeSimTool(client, args as Parameters<typeof probeSimTool>[1])),
  );

  server.tool(
    "get_account",
    "Which plan is this user on, and what does it limit? Call this BEFORE building a server-authoritative (sim.js) game, and whenever a sim room is denied. Reports the plan, how many CONCURRENT sim rooms it allows and how many are live, and confirms the classic (browser-hosted) tier is unlimited on every plan including keyless. Writing and DEPLOYING a sim game is never blocked; RUNNING one server-side — live rooms, probe_sim, and verify_game against a sim deploy — needs Pro, because it runs game logic on our CPU.",
    {},
    async () => wrap(await getAccountTool(client)),
  );

  server.tool(
    "set_share_preview",
    "Brand how a project's room links unfurl in chats/social (Discord, Slack, iMessage, X) and fill its public world page. Owner-scoped — needs login. Set any of: name (the link title), description (the blurb; pass \"\" to clear), about + rules (the world page's crawlable content — write these for every game you deploy), and an image via imageUrl (https) OR imageData (base64 or data: URI — uploaded & hosted) OR clearImage:true to revert to the default. Only one image action per call.",
    {
      projectId: z.string().describe("The project whose share preview to set."),
      name: z.string().optional().describe("Unfurl title / game rename. Non-empty, ≤ 80 chars."),
      description: z.string().optional().describe('Unfurl description, ≤ 200 chars. Pass "" to clear it.'),
      about: z.string().optional().describe('What the game is and what makes it fun — shown on its /world page + in-room info panel, ≤ 1200 chars. Pass "" to clear.'),
      rules: z.string().optional().describe('How to play — controls, goal, rules. Shown under "How to play", ≤ 2000 chars. Pass "" to clear.'),
      imageUrl: z.string().optional().describe("External https:// image URL (stored as-is; recommended 1200×630)."),
      imageData: z.string().optional().describe("Image as base64 or a data: URI (PNG/JPEG/WebP, ≤ 2 MB) — uploaded and hosted."),
      clearImage: z.boolean().optional().describe("Revert the image to the default /og.png."),
    },
    async (args) => wrap(await setSharePreviewTool(client, args)),
  );

  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error("[antics/mcp] fatal:", err);
  process.exit(1);
});
