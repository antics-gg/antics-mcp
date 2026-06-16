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
  type ToolResult,
} from "./tools.js";

const wrap = (r: ToolResult) => ({ content: [{ type: "text" as const, text: r.text }] });

// Shown to the agent on connect, so it builds against the real SDK instead of probing the
// platform or inventing an API (the common failure mode without this).
const INSTRUCTIONS = `antics deploys a web game — a single self-contained HTML file OR a multi-file project — as a LIVE multiplayer web game with rooms, real-time state sync, and leaderboards.

Flow: build the game against the antics browser SDK, then call deploy_game. For a one-file game pass it as \`html\`; for a real project (HTML + JS + CSS + assets) pass \`files\` (a path -> content map; binary assets as data: URIs; entry is index.html). You get back a /r/<code> link to share; opening it on two devices plays together.

Before writing anything non-trivial, call get_docs — it returns the complete SDK API plus working examples. The essentials:
- Import same-origin (the platform serves it): import { joinRoom } from "/sdk/v1.js"
- const room = await joinRoom({})  // zero-config when hosted by antics: it auto-detects the server and room code
- Shared, host-authoritative state: room.setState({...}) / room.onState((state, from) => {})  // only the host may write it; gate with room.isHost
- Per-player state: room.me.setState({...}) / room.onPlayerState((player, state) => {})
- Events: room.send(type, payload) / room.on(type, (payload, from) => {})
- Leaderboard: await room.submitScore(n)
Do NOT fetch the SDK source or invent a different API — call get_docs and follow it.`;

async function main(): Promise<void> {
  const creds = await loadCredentials();
  const client = new ApiClient({
    ...(creds.baseUrl ? { baseUrl: creds.baseUrl } : {}),
    ...(creds.token ? { token: creds.token } : {}),
  });

  const server = new McpServer({ name: "antics", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.tool(
    "get_docs",
    "Get the complete antics SDK API reference + working examples (llms.txt). Call this BEFORE writing a game so it integrates correctly in one shot.",
    {},
    async () => wrap(await getDocsTool(client)),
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
    "Create a project; returns its id, publishable key (pk_), and secret key (sk_, shown once).",
    { name: z.string() },
    async (args) => wrap(await createProjectTool(client, args)),
  );

  server.tool(
    "get_leaderboard",
    "Read a project's leaderboard (top scores).",
    { projectId: z.string(), board: z.string().optional() },
    async (args) => wrap(await getLeaderboardTool(client, args)),
  );

  server.tool("list_projects", "List your projects (requires login).", {}, async () =>
    wrap(await listProjectsTool(client)),
  );

  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error("[antics/mcp] fatal:", err);
  process.exit(1);
});
