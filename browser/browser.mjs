// Starts Playwright MCP, where each session has its own empty browser, and next to it the program
// that holds an open login (logins.mjs). Both only answer inside the app.
import { spawn } from "node:child_process";

import { chromium } from "playwright-core";

import { createLogins } from "./logins.mjs";

const pages = spawn(process.execPath, ["/app/cli.js", ...process.argv.slice(2)], { stdio: "inherit" });
pages.on("exit", (code) => process.exit(code ?? 1));

const logins = createLogins({ chromium, tunnel: process.env.TUNNEL || "http://127.0.0.1:3128" });
logins.listen(8932, "127.0.0.1");
process.on("SIGTERM", async () => {
  await logins.stop();
  pages.kill();
});
