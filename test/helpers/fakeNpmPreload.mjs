// New for Teams.
// Preloaded (node --import) into a real server, for test/system/updater*.test.ts: every run of npm's
// own script runs the fake named by MT_FAKE_NPM instead. findNpmCli still finds the real one, so
// nothing here may reach a registry.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const real = childProcess.execFile;
childProcess.execFile = (file, args, ...rest) => real(file, args?.[0]?.endsWith("npm-cli.js") ? [process.env.MT_FAKE_NPM, ...args.slice(1)] : args, ...rest);
syncBuiltinESMExports();
