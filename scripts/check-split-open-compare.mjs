// Temporary, for this pull request only: main and this branch open the same
// split in the same browser, alternately, and the medians are printed.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { probeTerminals, terminalHolds } from "./terminal-probe.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const here = fileURLToPath(new URL("..", import.meta.url));
const before = `${here}.compare-main`;
if (!existsSync(before)) {
  execFileSync("git", ["fetch", "--depth=1", "origin", "main"], { cwd: here });
  execFileSync("git", ["worktree", "add", "--detach", before, "FETCH_HEAD"], { cwd: here });
}
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const ids = ["w1:p1", "w1:p2", "w1:p3", "w1:p4"];
const panes = ids.map((pane_id) => ({ pane_id, tab_id: "w1:t1", workspace_id: "w1", cwd: "/work", agent_status: "idle" }));
const rects = new Map(ids.map((id, index) => [id, { x: (index % 2) * 60, y: Math.floor(index / 2) * 20, width: 60, height: 20 }]));

async function serve(root, linger, [cli, screen, exitMs]) {
  const { createHerdrHttpServer } = await import(`${root}/src/http-server.mjs`);
  const { PaneAttachments } = await import(`${root}/src/pane-attachments.mjs`);
  const attachments = new PaneAttachments({
    log: () => {},
    options: linger ? { lingerMs: 2_000 } : {},
    resolveTerminal: async (paneId) => {
      await delay(cli);
      return { command: "herdr", args: ["terminal", "attach", paneId], env: {}, terminalId: paneId, cols: 60, rows: 20 };
    },
    spawnPty: ({ args, cols, rows, onData, onExit }) => {
      let ended = false;
      let exit;
      const exited = new Promise((resolve) => { exit = resolve; });
      // A full screen of coloured text, as an agent's pane has.
      const draw = (width, height) => setTimeout(() => {
        if (ended) return;
        const lines = Array.from({ length: height - 1 }, (_, y) => `\x1b[3${y % 7 + 1}m${"lorem ipsum ".repeat(30).slice(0, width - 1)}`);
        onData(`\x1b[?1049h\x1b[H\x1b[2J\x1b[0mpane ${args[2]}\r\n${lines.slice(0, height - 2).join("\r\n")}`);
      }, screen);
      draw(cols, rows);
      return { exited, write() {}, pause() {}, resume() {}, resize: draw, kill() { ended = true; setTimeout(() => { exit(); onExit(0); }, exitMs); } };
    },
  });
  const { server } = createHerdrHttpServer({
    attachments, logger: { info() {}, error() {} },
    herdr: {
      async snapshot() { return { workspaces: [{ workspace_id: "w1", label: "Platform" }], tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "Four" }], panes: panes.map((pane) => ({ ...pane })), agents: [] }; },
      async readPane() { return "$ "; }, async sendText() {}, async sendKeys() {},
      async paneLayout(paneId) {
        await delay(cli);
        return { layout: { area: { x: 0, y: 0, width: 120, height: 40 }, focused_pane_id: paneId, zoomed: false, tab_id: "w1:t1", panes: ids.map((pane_id) => ({ pane_id, rect: rects.get(pane_id) })) } };
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { url: `http://127.0.0.1:${server.address().port}`, close: async () => { attachments.close(); await new Promise((resolve) => server.close(resolve)); } };
}

async function open(browser, url, hover) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1600, height: 1000 } });
  await probeTerminals(context);
  const page = await context.newPage();
  await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
  await terminalHolds(page, "#terminal-xterm", "pane w1:p1");
  await delay(400);
  if (hover) { await page.locator('.split-session-button[data-tab-id="w1:t1"]').hover(); await delay(300); }
  const times = await page.evaluate((wanted) => new Promise((resolve) => {
    const began = performance.now();
    const at = () => Math.round(performance.now() - began);
    document.querySelector('.split-session-button[data-tab-id="w1:t1"]').click();
    const handler = at();
    let frame = null;
    const look = () => {
      if (frame === null && document.querySelector(".pane-grid:not([hidden]) .pane-grid-cell")) frame = at();
      // One frame more, for what the last output draws.
      if (wanted.every((id) => window.__terminalText(`.pane-grid-cell[data-pane-id="${id}"]`)?.includes(`pane ${id}`))) requestAnimationFrame(() => resolve({ handler, frame, all: at() }));
      else requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }), ids);
  // How long the page is held up at most in the 2.5 s after the screen is shown.
  times.stall = await page.evaluate(() => new Promise((resolve) => {
    const began = performance.now();
    let last = began;
    let longest = 0;
    const tick = () => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
      if (now - began > 2_500) resolve(Math.round(longest)); else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));
  await context.close();
  return times;
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
for (const [renderer, args] of [["webgl", []], ["dom", ["--disable-webgl"]]]) {
  const browser = await chromium.launch({ args: ["--no-sandbox", ...args] });
  try {
    for (const [herdr, times] of [["herdr-25/15/25ms", [25, 15, 25]]]) {
      const main = await serve(before, false, times);
      const branch = await serve(here.replace(/\/$/u, ""), true, times);
      const rows = { main: [], branch: [], "branch-hover": [] };
      for (let round = 0; round < 5; round += 1) {
        const seen = { main: await open(browser, main.url, false), branch: await open(browser, branch.url, false) };
        await delay(2_200);
        seen["branch-hover"] = await open(browser, branch.url, true);
        await delay(2_200);
        // The first round loads and compiles everything.
        if (round > 0) for (const name of Object.keys(rows)) rows[name].push(seen[name]);
      }
      for (const [name, list] of Object.entries(rows)) {
        console.log(`timing ${renderer} ${herdr} ${name} ${JSON.stringify(Object.fromEntries(["handler", "frame", "all", "stall"].map((key) => [key, median(list.map((item) => item[key]))])))} all=[${list.map((item) => item.all)}]`);
      }
      await main.close();
      await branch.close();
    }
  } finally {
    await browser.close();
  }
}
execFileSync("git", ["worktree", "remove", "--force", before], { cwd: here });
