import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { applyPlan, knownClients, planClients, upsertCodexToml, upsertJson, type Disk } from "../../src/clients.js";

const cmd = { command: "/usr/local/bin/node", args: ["/opt/mcp-teams/dist/index.js"] };

describe("upsertJson", () => {
  it("creates a config file that doesn't exist yet", () => {
    const r = upsertJson(null, "mcpServers", cmd);
    expect(r.status).toBe("added");
    expect(JSON.parse(r.text!)).toEqual({ mcpServers: { teams: cmd } });
  });

  it("adds our entry and keeps everything else (shape as in Gemini's settings.json)", () => {
    const text = JSON.stringify({ ui: { theme: "dark" }, mcpServers: { notion: { command: "npx", args: ["notion"], trust: true } } });
    const r = upsertJson(text, "mcpServers", cmd);
    expect(r.status).toBe("added");
    expect(JSON.parse(r.text!)).toEqual({
      ui: { theme: "dark" },
      mcpServers: { notion: { command: "npx", args: ["notion"], trust: true }, teams: cmd },
    });
  });

  it("adds an mcpServers section where there is none (Claude Desktop)", () => {
    const r = upsertJson(JSON.stringify({ preferences: { a: 1 } }), "mcpServers", cmd);
    expect(JSON.parse(r.text!)).toEqual({ preferences: { a: 1 }, mcpServers: { teams: cmd } });
  });

  it("uses VS Code's 'servers' with type stdio", () => {
    const r = upsertJson(JSON.stringify({ servers: {} }), "servers", { type: "stdio", ...cmd });
    expect(JSON.parse(r.text!).servers.teams).toEqual({ type: "stdio", ...cmd });
  });

  it("leaves an up-to-date entry alone, updates an old copy of ours and keeps fields added to it", () => {
    const same = JSON.stringify({ mcpServers: { teams: { ...cmd, trust: true } } });
    expect(upsertJson(same, "mcpServers", cmd)).toEqual({ status: "unchanged" });
    const old = JSON.stringify({ mcpServers: { teams: { command: "node", args: ["/old/mcp-teams/dist/index.js"], trust: true } } });
    const r = upsertJson(old, "mcpServers", cmd);
    expect(r.status).toBe("updated");
    expect(JSON.parse(r.text!).mcpServers.teams).toEqual({ ...cmd, trust: true });
  });

  it("never touches someone else's 'teams' or a file it can't parse", () => {
    expect(upsertJson(JSON.stringify({ mcpServers: { teams: { command: "other-tool" } } }), "mcpServers", cmd)).toEqual({ status: "foreign" });
    expect(upsertJson("{ // comments\n}", "mcpServers", cmd)).toEqual({ status: "unreadable" });
    expect(upsertJson("[]", "mcpServers", cmd)).toEqual({ status: "unreadable" });
  });
});

describe("upsertCodexToml", () => {
  const table = '[mcp_servers.teams]\ncommand = "/usr/local/bin/node"\nargs = ["/opt/mcp-teams/dist/index.js"]\n';

  it("appends our table, then leaves it alone", () => {
    const text = 'model = "o4"\n\n[mcp_servers.web-mcp]\ncommand = "web"\n';
    const r = upsertCodexToml(text, cmd);
    expect(r).toEqual({ status: "added", text: `${text}\n${table}` });
    expect(upsertCodexToml(r.text!, cmd)).toEqual({ status: "unchanged" });
    expect(upsertCodexToml(null, cmd)).toEqual({ status: "added", text: table });
  });

  it("updates an old copy of ours and keeps the tables after it", () => {
    const text = '[mcp_servers.teams]\ncommand = "node"\nargs = ["/old/mcp-teams/dist/index.js"]\n\n[desktop]\nx = 1\n';
    expect(upsertCodexToml(text, cmd)).toEqual({ status: "updated", text: `${table}\n[desktop]\nx = 1\n` });
  });

  it("escapes Windows paths and leaves someone else's table alone", () => {
    const win = upsertCodexToml(null, { command: "C:\\node\\node.exe", args: ["C:\\mcp-teams\\dist\\index.js"] });
    expect(win.text).toContain('command = "C:\\\\node\\\\node.exe"');
    expect(upsertCodexToml('[mcp_servers.teams]\ncommand = "other"\n', cmd)).toEqual({ status: "foreign" });
  });
});

describe("knownClients and planClients", () => {
  it("knows where each app keeps its config on each platform", () => {
    const mac = Object.fromEntries(knownClients("/Users/a", "darwin", {}).map((c) => [c.name, posix.join(c.dir, c.file)]));
    expect(mac["Claude Desktop"]).toBe("/Users/a/Library/Application Support/Claude/claude_desktop_config.json");
    expect(mac["VS Code"]).toBe("/Users/a/Library/Application Support/Code/User/mcp.json");
    expect(mac["Antigravity CLI"]).toBe("/Users/a/.gemini/config/mcp_config.json");
    expect(mac.Codex).toBe("/Users/a/.codex/config.toml");
    const win = Object.fromEntries(knownClients("C:/Users/a", "win32", { APPDATA: "C:/Users/a/AppData/Roaming" }).map((c) => [c.name, c.dir]));
    expect(win["Claude Desktop"]).toBe("C:\\Users\\a\\AppData\\Roaming\\Claude");
    expect(win["Antigravity CLI"]).toBe("C:\\Users\\a\\.gemini\\antigravity-cli");
  });

  it("plans only for installed apps, and applying keeps a backup", () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-teams-home-"));
    mkdirSync(join(home, ".cursor"));
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { rigour: { command: "r", args: [] } } }));
    mkdirSync(join(home, ".codex"));
    const plans = planClients(cmd, knownClients(home, "linux", {}));
    expect(plans.map((p) => [p.client.name, p.status])).toEqual([["Cursor", "added"], ["Codex", "added"]]);
    for (const p of plans) applyPlan(p);
    expect(JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers).toEqual({ rigour: { command: "r", args: [] }, teams: cmd });
    expect(existsSync(join(home, ".cursor", "mcp.json.mcp-teams.bak"))).toBe(true);
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toContain("[mcp_servers.teams]");
    expect(planClients(cmd, knownClients(home, "linux", {})).map((p) => p.status)).toEqual(["unchanged", "unchanged"]);
  });

  it("plans for Antigravity CLI and writes to config/mcp_config.json", () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-teams-home-"));
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { existing: { command: "e", args: [] } } }));
    const plans = planClients(cmd, knownClients(home, "linux", {}));
    expect(plans.map((p) => [p.client.name, p.status])).toEqual([["Gemini CLI", "added"], ["Antigravity CLI", "added"]]);
    const antigravityPlan = plans.find((p) => p.client.name === "Antigravity CLI")!;
    applyPlan(antigravityPlan);
    expect(JSON.parse(readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8")).mcpServers).toEqual({
      existing: { command: "e", args: [] },
      teams: cmd,
    });
    expect(existsSync(join(home, ".gemini", "config", "mcp_config.json.mcp-teams.bak"))).toBe(true);
    expect(planClients(cmd, knownClients(home, "linux", {})).find((p) => p.client.name === "Antigravity CLI")?.status).toBe("unchanged");
  });
});

describe("#304: the Microsoft Store (MSIX) Claude Desktop", () => {
  const env = { APPDATA: "C:\\Users\\a\\AppData\\Roaming", LOCALAPPDATA: "D:\\Local" };
  const LOCAL = env.LOCALAPPDATA;
  const CLASSIC = win32.join(env.APPDATA, "Claude");
  const inPackage = (name: string, local = LOCAL) => win32.join(local, "Packages", name, "LocalCache", "Roaming", "Claude");
  const inData = (name: string) => win32.join(LOCAL, "Claude-Data", name);
  const config = (dir: string) => win32.join(dir, "claude_desktop_config.json");

  /** A Windows disk that holds these paths (and the folders above them); names compare without case. */
  const disk = (...paths: string[]): Disk => {
    const all = new Map<string, string>();
    for (let path of paths) for (; win32.dirname(path) !== path; path = win32.dirname(path)) all.set(path.toLowerCase(), path);
    return {
      exists: (path) => all.has(path.toLowerCase()),
      folders: (dir) => [...all.values()].filter((path) => win32.dirname(path).toLowerCase() === dir.toLowerCase()).map((path) => win32.basename(path)),
    };
  };
  const claude = (d: Disk, e: NodeJS.ProcessEnv = env) =>
    knownClients("C:\\Users\\a", "win32", e, d).filter((c) => c.name.startsWith("Claude")).map((c) => [c.name, c.dir]);

  it("is found in its package, next to the one in %APPDATA%", () => {
    expect(claude(disk(inPackage("Claude_pzs8sxrjxfjjc")))).toEqual([
      ["Claude Desktop", CLASSIC],
      ["Claude Desktop (Store)", inPackage("Claude_pzs8sxrjxfjjc")],
    ]);
  });

  it("is not listed without the package, or when the app never made its folder", () => {
    expect(claude(disk())).toEqual([["Claude Desktop", CLASSIC]]);
    expect(claude(disk(win32.join(LOCAL, "Packages", "Claude_pzs8sxrjxfjjc", "LocalState")))).toEqual([["Claude Desktop", CLASSIC]]);
  });

  it("ignores other packages, also ones whose name only starts alike", () => {
    expect(claude(disk(inPackage("ClaudeNotes_abc"), inPackage("Vendor.Claude_abc")))).toEqual([["Claude Desktop", CLASSIC]]);
  });

  it("a newer build's Claude-Data folder comes before the package's own", () => {
    const d = disk(inPackage("Claude_PZS8"), config(inData("claude_pzs8")));
    expect(claude(d)).toEqual([["Claude Desktop", CLASSIC], ["Claude Desktop (Store)", inData("claude_pzs8")]]);
    // The package needs no LocalCache for that.
    expect(claude(disk(win32.join(LOCAL, "Packages", "Claude_pzs8", "LocalState"), config(inData("claude_pzs8"))))[1]).toEqual(["Claude Desktop (Store)", inData("claude_pzs8")]);
  });

  it("a Claude-Data folder without a config, or left behind by an uninstalled package, doesn't count", () => {
    expect(claude(disk(inPackage("Claude_pzs8"), inData("claude_pzs8")))[1]).toEqual(["Claude Desktop (Store)", inPackage("Claude_pzs8")]);
    expect(claude(disk(config(inData("claude_pzs8"))))).toEqual([["Claude Desktop", CLASSIC]]);
    expect(claude(disk(inPackage("Claude_other"), config(inData("claude_pzs8"))))[1]).toEqual(["Claude Desktop (Store)", inPackage("Claude_other")]);
  });

  // Windows lets the Store app read the file in %APPDATA% while its package has none. A new file in
  // the package would hide that one, with the user's other servers in it.
  it("a package without a config is left out when %APPDATA% has one, which the app then reads", () => {
    const store = inPackage("Claude_pzs8");
    expect(claude(disk(store, config(CLASSIC)))).toEqual([["Claude Desktop", CLASSIC]]);
    expect(claude(disk(config(store), config(CLASSIC)))[1]).toEqual(["Claude Desktop (Store)", store]);
    expect(claude(disk(store, CLASSIC))[1]).toEqual(["Claude Desktop (Store)", store]);
  });

  it("with several, one with a config goes first, then the first by name", () => {
    expect(claude(disk(inPackage("Claude_b"), inPackage("Claude_a")))[1]).toEqual(["Claude Desktop (Store)", inPackage("Claude_a")]);
    expect(claude(disk(inPackage("Claude_a"), config(inPackage("Claude_b"))))[1]).toEqual(["Claude Desktop (Store)", inPackage("Claude_b")]);
    expect(claude(disk(win32.join(LOCAL, "Packages", "Claude_a", "LocalState"), inPackage("Claude_b")))[1]).toEqual(["Claude Desktop (Store)", inPackage("Claude_b")]);
    const both = disk(inPackage("Claude_b"), inPackage("Claude_a"), config(inData("claude_b")), config(inData("claude_a")));
    expect(claude(both)[1]).toEqual(["Claude Desktop (Store)", inData("claude_a")]);
  });

  it("without %LOCALAPPDATA% it looks under the home folder", () => {
    const dir = inPackage("Claude_pzs8", "C:\\Users\\a\\AppData\\Local");
    expect(claude(disk(dir), {})[1]).toEqual(["Claude Desktop (Store)", dir]);
  });

  it("is looked for on Windows only", () => {
    const never: Disk = { exists: () => { throw new Error("read"); }, folders: () => { throw new Error("read"); } };
    for (const platform of ["darwin", "linux"] as const) expect(knownClients("/home/a", platform, env, never).map((c) => c.name)).not.toContain("Claude Desktop (Store)");
  });

  it("a disk that can't be read has no Store app", () => {
    expect(knownClients(join(tmpdir(), "mcp-teams-no-such-home"), "win32", {}).map((c) => c.name)).not.toContain("Claude Desktop (Store)");
  });

  // Real folders with Windows paths exist on Windows only.
  it.runIf(process.platform === "win32")("on a real disk, setup's plan writes to both Claude Desktops", () => {
    const home = mkdtempSync(join(tmpdir(), "mcp-teams-home-"));
    const e = { APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local") };
    const moved = join(home, "moved");
    mkdirSync(join(e.APPDATA, "Claude"), { recursive: true });
    mkdirSync(join(e.LOCALAPPDATA, "Packages"), { recursive: true });
    mkdirSync(join(moved, "LocalCache", "Roaming", "Claude"), { recursive: true });
    symlinkSync(moved, join(e.LOCALAPPDATA, "Packages", "Claude_pzs8"), "junction"); // app data kept elsewhere
    const store = join(e.LOCALAPPDATA, "Packages", "Claude_pzs8", "LocalCache", "Roaming", "Claude");
    writeFileSync(join(store, "claude_desktop_config.json"), JSON.stringify({ theme: "dark" }));
    const plans = planClients(cmd, knownClients(home, "win32", e));
    expect(plans.map((p) => [p.client.name, p.status])).toEqual([["Claude Desktop", "added"], ["Claude Desktop (Store)", "added"]]);
    for (const p of plans) applyPlan(p);
    expect(JSON.parse(readFileSync(join(store, "claude_desktop_config.json"), "utf8"))).toEqual({ theme: "dark", mcpServers: { teams: cmd } });
    expect(existsSync(join(store, "claude_desktop_config.json.mcp-teams.bak"))).toBe(true);
  });
});

describe("serverCommand", () => {
  it("registers npx for a copy installed from npm, and this copy otherwise", async () => {
    const { serverCommand, NPX_COMMAND } = await import("../../src/setup.js");
    const { sep, join } = await import("node:path");
    const npm = join(sep, "home", "u", ".npm", "_npx", "abc", "node_modules", "mcp-teams", "dist", "index.js");
    expect(serverCommand(npm)).toEqual(NPX_COMMAND);
    const clone = join(sep, "home", "u", "mcp-teams", "dist", "index.js");
    expect(serverCommand(clone)).toEqual({ command: process.execPath, args: [clone] });
  });
});
