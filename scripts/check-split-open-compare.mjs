// Temporary, for this pull request only: v1.4.83, v1.4.84 and this branch open
// the same split in the same browser, by turns, and a key is pressed in one of
// its cells every 50 ms from the click on. Prints the medians.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, symlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { probeTerminals, terminalHolds } from "./terminal-probe.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const here = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/u, "");
const roots = { "v1.4.83": `${here}/.compare-83`, "v1.4.84": `${here}/.compare-84`, branch: here };
for (const [tag, root] of Object.entries(roots)) {
  if (tag === "branch" || existsSync(root)) continue;
  execFileSync("git", ["fetch", "--depth=1", "origin", `refs/tags/${tag}`], { cwd: here });
  execFileSync("git", ["worktree", "add", "--detach", root, "FETCH_HEAD"], { cwd: here });
  symlinkSync(`${here}/node_modules`, `${root}/node_modules`);
}
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const ids = ["w1:p1", "w1:p2", "w1:p3", "w1:p4"];
const panes = ids.map((pane_id) => ({ pane_id, tab_id: "w1:t1", workspace_id: "w1", cwd: "/work", agent_status: "idle" }));
const rects = new Map(ids.map((id, index) => [id, { x: (index % 2) * 60, y: Math.floor(index / 2) * 20, width: 60, height: 20 }]));

async function serve(root, linger) {
  const { createHerdrHttpServer } = await import(`${root}/src/http-server.mjs`);
  const { PaneAttachments } = await import(`${root}/src/pane-attachments.mjs`);
  const attachments = new PaneAttachments({
    log: () => {},
    options: linger ? { lingerMs: 2_000 } : {},
    resolveTerminal: async (paneId) => {
      await delay(25);
      return { command: "herdr", args: ["terminal", "attach", paneId], env: {}, terminalId: paneId, cols: 60, rows: 20 };
    },
    spawnPty: ({ args, cols, rows, onData, onExit }) => {
      let ended = false;
      let exit;
      let typed = "";
      const exited = new Promise((resolve) => { exit = resolve; });
      // A full screen of coloured text, as an agent's pane has, the typing on its last row.
      const draw = (width, height) => setTimeout(() => {
        if (ended) return;
        const lines = Array.from({ length: height - 3 }, (_, y) => `\x1b[3${y % 7 + 1}m${"lorem ipsum ".repeat(30).slice(0, width - 1)}`);
        onData(`\x1b[?1049h\x1b[H\x1b[2J\x1b[0mpane ${args[2]}\r\n${lines.join("\r\n")}\x1b[0m\r\n#${typed}`);
      }, 15);
      draw(cols, rows);
      return {
        exited, pause() {}, resume() {}, resize: draw,
        write(data) { typed += data; onData(data); },
        kill() { ended = true; setTimeout(() => { exit(); onExit(0); }, 25); },
      };
    },
  });
  const { server } = createHerdrHttpServer({
    attachments, logger: { info() {}, error() {} },
    herdr: {
      async snapshot() { return { workspaces: [{ workspace_id: "w1", label: "Platform" }], tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "Four" }], panes: panes.map((pane) => ({ ...pane })), agents: [] }; },
      async readPane() { return "$ "; }, async sendText() {}, async sendKeys() {},
      async paneLayout(paneId) {
        await delay(25);
        return { layout: { area: { x: 0, y: 0, width: 120, height: 40 }, focused_pane_id: paneId, zoomed: false, tab_id: "w1:t1", panes: ids.map((pane_id) => ({ pane_id, rect: rects.get(pane_id) })) } };
      },
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { url: `http://127.0.0.1:${server.address().port}`, close: async () => { attachments.close(); await new Promise((resolve) => server.close(resolve)); } };
}

async function start(browser, url) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1600, height: 1000 } });
  await probeTerminals(context);
  const page = await context.newPage();
  await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
  await terminalHolds(page, "#terminal-xterm", "pane w1:p1");
  await delay(400);
  return { context, page };
}

// Keys pressed right after the click, without a press anywhere else: where they go.
async function focus(browser, url) {
  const { context, page } = await start(browser, url);
  await page.locator('.split-session-button[data-tab-id="w1:t1"]').click();
  const where = await page.evaluate(() => { const at = document.activeElement; return at?.id || at?.className || at?.tagName; });
  await context.close();
  return where;
}

async function typing(browser, url) {
  const { context, page } = await start(browser, url);
  const result = await page.evaluate((wanted) => new Promise((resolve) => {
    const EVERY = 50;
    const keys = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789bcdfghjknqtvwxyz"];
    const where = '.pane-grid-cell[data-pane-id="w1:p2"]';
    const text = (id) => window.__terminalText(`.pane-grid-cell[data-pane-id="${id}"]`) ?? "";
    let longTask = 0;
    new PerformanceObserver((list) => { for (const entry of list.getEntries()) longTask = Math.max(longTask, entry.duration); }).observe({ type: "longtask" });
    const seen = new Map();
    let sent = 0;
    let all = null;
    const began = performance.now();
    const now = () => performance.now() - began;
    // A key that came due while the page was held up is pressed as soon as it is not, as the browser delivers it.
    const press = () => {
      while (sent < keys.length && now() >= (sent + 1) * EVERY) {
        document.querySelector(`${where} textarea`)?.dispatchEvent(new InputEvent("input", { data: keys[sent], inputType: "insertText", bubbles: true, composed: true }));
        sent += 1;
      }
    };
    const timer = setInterval(press, 10);
    const look = () => {
      const typed = text("w1:p2").split("#")[1] ?? "";
      for (const key of typed) if (!seen.has(key)) seen.set(key, now());
      if (all === null && wanted.every((id) => text(id).includes(`pane ${id}`))) all = now();
      if (now() < keys.length * EVERY + 1_000) { requestAnimationFrame(look); return; }
      clearInterval(timer);
      const waits = keys.flatMap((key, index) => (seen.has(key) ? [seen.get(key) - (index + 1) * EVERY] : []));
      resolve({ all, firstKeyShown: Math.min(...seen.values()), longestWait: Math.max(...waits), lost: keys.length - seen.size, longTask,
        webgl: document.querySelectorAll('.pane-grid [data-terminal-renderer="webgl"]').length });
    };
    requestAnimationFrame(look);
    document.querySelector('.split-session-button[data-tab-id="w1:t1"]').click();
  }), ids);
  await context.close();
  return result;
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
for (const [renderer, args] of [["webgl", []], ["dom", ["--disable-webgl"]]]) {
  const browser = await chromium.launch({ args: ["--no-sandbox", ...args] });
  const servers = {};
  try {
    for (const [name, root] of Object.entries(roots)) servers[name] = await serve(root, name !== "v1.4.83");
    const rows = Object.fromEntries(Object.keys(roots).map((name) => [name, []]));
    for (let round = 0; round < (renderer === "webgl" ? 5 : 3); round += 1) {
      for (const name of Object.keys(roots)) {
        const seen = await typing(browser, servers[name].url);
        if (round > 0) rows[name].push(seen);
      }
    }
    for (const [name, list] of Object.entries(rows)) {
      console.log(`timing ${renderer} ${name} ${JSON.stringify(Object.fromEntries(Object.keys(list[0]).map((key) => [key, Math.round(median(list.map((item) => item[key])))])))} focus=${await focus(browser, servers[name].url)}`);
    }
  } finally {
    await browser.close();
    for (const server of Object.values(servers)) await server.close();
  }
}
for (const [tag, root] of Object.entries(roots)) if (tag !== "branch") execFileSync("git", ["worktree", "remove", "--force", root], { cwd: here });
