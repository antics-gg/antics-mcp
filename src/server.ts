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
import { createProjectTool, deployGameTool, getLeaderboardTool, listProjectsTool, type ToolResult } from "./tools.js";

const wrap = (r: ToolResult) => ({ content: [{ type: "text" as const, text: r.text }] });

async function main(): Promise<void> {
  const creds = await loadCredentials();
  const client = new ApiClient({
    ...(creds.baseUrl ? { baseUrl: creds.baseUrl } : {}),
    ...(creds.token ? { token: creds.token } : {}),
  });

  const server = new McpServer({ name: "antics", version: "0.1.0" });

  server.tool(
    "deploy_game",
    "Deploy a single HTML game file and get a playable multiplayer URL (keyless if no projectId).",
    { html: z.string().describe("The full HTML of the game (single file)."), projectId: z.string().optional() },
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
