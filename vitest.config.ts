import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // Vite strips types from .ts and .mts only; the launcher is src/launch.cts (#304).
  oxc: { include: /\.([cm]?ts|[jt]sx)$/ },
  test: {
    // No server a test starts may ask npm for updates (#304). The updater's tests pass their own env.
    env: { TEAMS_MCP_NO_UPDATE: "1" },
    // Agent worktrees (.claude/worktrees/*) hold whole copies of the repository.
    exclude: [...configDefaults.exclude, ".claude/**"],
  },
});
