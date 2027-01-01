// New for Teams.
// #304 (ADR 0002 decision 4): get_version says whether this server updates itself, and why not.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExtensionBridge } from "../../src/bridge.js";
import { TOKEN } from "../helpers/bridgeHarness.js";
import { getVersion } from "../helpers/getVersion.js";
import { makeStore, removeTempDirs } from "../helpers/launcherStore.js";

afterEach(removeTempDirs);

/** get_version on a bridge that was never started. */
const read = (launcher: { home: string; env: NodeJS.ProcessEnv; npmCli: string | null }, autoUpdate?: boolean) =>
  getVersion(new ExtensionBridge(0, TOKEN, "0.0.0"), { port: 0, token: TOKEN, autoUpdate }, { launcher });

const launched = { TEAMS_MCP_LAUNCHED: "0.26.1" };

describe("#304: get_version's updates", () => {
  it("#304: on, or the reason it is off", async () => {
    const home = makeStore();
    expect((await read({ home, env: launched, npmCli: "npm-cli.js" })).updates).toBe("on");
    expect((await read({ home, env: launched, npmCli: "npm-cli.js" }, false)).updates).toBe("config autoUpdate=false");
    expect((await read({ home, env: launched, npmCli: null })).updates).toBe("npm not found");
    expect((await read({ home, env: {}, npmCli: "npm-cli.js" })).updates).toBe("not started by the launcher");
    expect((await read({ home, env: { ...launched, TEAMS_MCP_NO_UPDATE: "1" }, npmCli: "npm-cli.js" })).updates).toBe("TEAMS_MCP_NO_UPDATE");
  });

  it("#304: with why the last check failed", async () => {
    const home = makeStore();
    mkdirSync(join(home, "update"));
    writeFileSync(join(home, "update", "state.json"), JSON.stringify({ lastCheckAt: 1, nextCheckAt: 0, failures: 1, lastError: "ENOTFOUND", latest: null }));
    expect(await read({ home, env: launched, npmCli: "npm-cli.js" })).toMatchObject({ updates: "on", lastUpdateError: "ENOTFOUND" });
  });
});
