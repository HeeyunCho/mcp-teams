import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // Vite strips types from .ts and .mts only; the launcher is src/launch.cts (#304).
  oxc: { include: /\.([cm]?ts|[jt]sx)$/ },
  test: {
    // Agent worktrees (.claude/worktrees/*) hold whole copies of the repository.
    exclude: [...configDefaults.exclude, ".claude/**"],
  },
});
