/**
 * Local capture — the DEFAULT path for verify_game.
 *
 * antics-mcp already runs as a node process on the user's machine (npm bin, stdio
 * transport), so it can launch the browser itself. Doing so is strictly better on every
 * axis that matters: the capture costs the platform nothing, throughput scales with users
 * instead of with one box, and it removes the single largest consumer from the server
 * (~500 MB + half a core per capture — the reason captures were serialised to one and the
 * reason maxSimRooms had to stay small).
 *
 * The capture logic itself is NOT duplicated here: it is `antics-harness`, the same module
 * the server runs, so the two paths cannot drift. What this file owns is only the decision
 * — can we run a browser? — and the session/lockstep plumbing to the server, which still
 * owns the sim runner.
 *
 * Falls back to the server whenever a local browser isn't available: no playwright
 * installed, no chromium binary, or a hosted MCP deployment where this process isn't on
 * the user's machine at all.
 */

import { runCapture, type SimControl, type VerifyRequest, type VerifyResult } from "antics-harness";
import type { ApiClient } from "antics-client";

/** Chromium launch flags — software GL, since a headless host has no GPU. */
const CHROMIUM_ARGS = [
  "--enable-unsafe-swiftshader",
  "--use-gl=angle",
  "--use-angle=swiftshader",
  "--ignore-gpu-blocklist",
  "--no-sandbox",
];

export interface LocalCaptureOutcome {
  result?: VerifyResult;
  /** Why we fell back, when we did — surfaced so the agent knows which path ran. */
  fellBack?: string;
}

/** Is a usable local browser available? Resolves the module AND the binary. */
async function resolveChromium(): Promise<typeof import("playwright").chromium | null> {
  // Escape hatch: force the server path. Useful when a host's local browser is broken or
  // sandboxed, or to reproduce exactly what a browserless agent sees.
  const pref = process.env["ANTICS_LOCAL_CAPTURE"];
  if (pref === "0" || pref === "false") return null;
  try {
    const pw = (await import("playwright")) as typeof import("playwright");
    // executablePath() throws when the browser binary was never downloaded — catching it
    // here is what turns "npx playwright install chromium" from a crash into a fallback.
    pw.chromium.executablePath();
    return pw.chromium;
  } catch {
    return null;
  }
}

/**
 * Try to run the capture locally. Returns `{ result }` on success, or `{ fellBack }` with
 * a human-readable reason when the caller should use the server path instead.
 */
export async function tryLocalCapture(
  client: ApiClient,
  args: { hash?: string; room?: string; sandbox?: boolean } & Omit<VerifyRequest, "artifactHash" | "roomCode">,
): Promise<LocalCaptureOutcome> {
  const chromium = await resolveChromium();
  if (!chromium) {
    return {
      fellBack:
        process.env["ANTICS_LOCAL_CAPTURE"] === "0" || process.env["ANTICS_LOCAL_CAPTURE"] === "false"
          ? "local capture disabled by ANTICS_LOCAL_CAPTURE=0"
          : "no local browser (install one with `npx playwright install chromium` to capture locally and keep it off the server)",
    };
  }

  // The room + the right to drive its runner come from the server; the browser is ours.
  // `sandbox` matters at MINT time (it marks the room), so it rides the session request.
  const session = await client.verifySession({
    ...(args.hash ? { hash: args.hash } : {}),
    ...(args.room ? { room: args.room } : {}),
    ...(args.sandbox ? { sandbox: true } : {}),
  });

  const sim: SimControl = {
    status: async (roomCode) => {
      const s = await client.simControl(session).status(roomCode);
      return (s ?? null) as Awaited<ReturnType<SimControl["status"]>>;
    },
    step: (roomCode, n) => client.simControl(session).step(roomCode, n),
    setLatencyTicks: (roomCode, ticks) => client.simControl(session).setLatencyTicks(roomCode, ticks),
  };

  const browser = await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
  try {
    const req: VerifyRequest = {
      artifactHash: session.artifactHash,
      roomCode: session.roomCode,
      ...(session.isSim ? { expectSim: true } : {}),
      ...args,
    };
    const result = await runCapture(browser, req, {
      // The artifact is served by antics; the local browser fetches it over the internet.
      baseUrl: client.baseUrl,
      maxAdvanceSeconds: session.maxAdvanceSeconds,
      ...(session.isSim ? { sim } : {}),
    });
    return {
      result: {
        ...result,
        note: `${result.note} Captured LOCALLY (your machine's browser) — the platform ran only the game's room.`,
      },
    };
  } finally {
    await browser.close().catch(() => {});
  }
}
