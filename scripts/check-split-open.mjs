// Browser check of how a split tab opens, with the attaches kept for a moment
// after their last screen leaves, as src/index.mjs keeps them
// (ATTACH_LINGER_MS): the pane shown alone goes into its cell on the attach it
// has, and so do the cells of a grid gone back to at once. While Herdr's
// layout is read, the cells' sockets sign in but attach nothing; a tab opened
// again is drawn from its last layout before the new read answers, and moves
// to the new one after. A mouse resting on the split's row opens the cells'
// sockets and has their terminals looked up, attaches nothing, and lets them go
// when no click comes; a click then attaches on them. The composer has the
// typing at once, keys pressed in a cell reach its pane, those pressed before
// its attach was ready too, and no cell starts WebGL, which would hold them up.
// Prints how long each opening took until every cell showed its pane, the
// press's own work (`handler`) and the first frame with the cells in it
// (`frame`), then how long a cell took to show a key pressed in it, over the
// seconds after opening, and the longest the page was held up meanwhile; the
// times are the machine's and are not checked.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { ATTACH_LINGER_MS, PaneAttachments } from "../src/pane-attachments.mjs";
import { EXPECT_MS } from "../public/pane-grid.js";
import { probeTerminals, terminalHolds } from "./terminal-probe.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

// Herdr's own time: a CLI call, an attach's first screen, an attach's exit.
const CLI_MS = 25;
const SCREEN_MS = 15;
const EXIT_MS = 25;
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Tab w1:t1: four panes in quarters. Tab w1:t2: one pane.
const ids = ["w1:p1", "w1:p2", "w1:p3", "w1:p4"];
const panes = [
  ...ids.map((pane_id) => ({ pane_id, tab_id: "w1:t1", workspace_id: "w1", cwd: `/work/${pane_id.slice(3)}`, agent_status: "idle" })),
  { pane_id: "w1:p9", tab_id: "w1:t2", workspace_id: "w1", cwd: "/work/solo", agent_status: "idle" },
];
const rects = new Map(ids.map((id, index) => [id, { x: (index % 2) * 60, y: Math.floor(index / 2) * 20, width: 60, height: 20 }]));
rects.set("w1:p9", { x: 0, y: 0, width: 120, height: 40 });
const herdr = {
  async snapshot() {
    return {
      workspaces: [{ workspace_id: "w1", label: "Platform" }],
      tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "Four panes" }, { tab_id: "w1:t2", workspace_id: "w1", label: "Alone" }],
      panes: panes.map((pane) => ({ ...pane })),
      agents: [],
    };
  },
  async readPane() { return "$ "; },
  async sendText() {},
  async sendKeys() {},
  async paneLayout(paneId) {
    await delay(CLI_MS);
    const tabId = panes.find((pane) => pane.pane_id === paneId)?.tab_id;
    return { layout: { area: { x: 0, y: 0, width: 120, height: 40 }, focused_pane_id: paneId, zoomed: false, tab_id: tabId,
      panes: panes.filter((pane) => pane.tab_id === tabId).map((pane) => ({ pane_id: pane.pane_id, rect: rects.get(pane.pane_id) })) } };
  },
};
// The panes attached so far, one entry per `herdr terminal attach`.
const spawned = [];
// What was typed into each pane; its program shows it.
const typed = new Map();
const lookedUp = [];
// Added to a terminal's lookup, for a pane that takes long to attach.
let slow = 0;
const attachments = new PaneAttachments({
  log: () => {},
  options: { lingerMs: ATTACH_LINGER_MS },
  resolveTerminal: async (paneId) => {
    lookedUp.push(paneId);
    await delay(CLI_MS + slow);
    const rect = rects.get(paneId);
    return { command: "herdr", args: ["terminal", "attach", `term_${paneId}`], env: {}, terminalId: `term_${paneId}`, cols: rect.width, rows: rect.height };
  },
  spawnPty: ({ args, onData, onExit }) => {
    const paneId = args[2].replace(/^term_/u, "");
    spawned.push(paneId);
    let ended = false;
    let exit;
    const exited = new Promise((resolve) => { exit = resolve; });
    const draw = (words) => setTimeout(() => { if (!ended) onData(`\x1b[H\x1b[2J${words} ${paneId}`); }, SCREEN_MS);
    setTimeout(() => { if (!ended) onData("\x1b[?1049h"); }, 1);
    draw("pane");
    return {
      exited, pause() {}, resume() {},
      write(data) { typed.set(paneId, (typed.get(paneId) ?? "") + data); onData(data); },
      resize() { draw("pane"); },
      kill() { ended = true; setTimeout(() => { exit(); onExit(0); }, EXIT_MS); },
    };
  },
});
const { server } = createHerdrHttpServer({ herdr, attachments, logger: { info() {}, error() {} } });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ args: ["--no-sandbox"] });
try {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1600, height: 1000 } });
  await probeTerminals(context);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const sockets = [];
  page.on("websocket", (ws) => {
    const socket = { sent: [], ready: false, closed: false };
    ws.on("framesent", ({ payload }) => { try { socket.sent.push(JSON.parse(payload)); } catch {} });
    ws.on("framereceived", ({ payload }) => { try { if (JSON.parse(payload).type === "ready") socket.ready = true; } catch {} });
    ws.on("close", () => { socket.closed = true; });
    sockets.push(socket);
  });
  const until = async (test, what) => {
    for (let tries = 0; tries < 250; tries += 1) { if (test()) return; await delay(20); }
    assert.fail(what);
  };
  const cell = (id) => `.pane-grid-cell[data-pane-id="${id}"]`;
  const cellsShow = () => Promise.all(ids.map((id) => terminalHolds(page, cell(id), `pane ${id}`)));
  const row = page.locator('.split-session-button[data-tab-id="w1:t1"]');
  // From the press on the split's row until every cell shows its pane, in the page's own time.
  const timedOpen = () => page.evaluate((wanted) => new Promise((resolve) => {
    const began = performance.now();
    document.querySelector('.split-session-button[data-tab-id="w1:t1"]').click();
    const handler = Math.round(performance.now() - began);
    let frame = null;
    const look = () => {
      if (frame === null && document.querySelector(".pane-grid:not([hidden]) .pane-grid-cell")) frame = Math.round(performance.now() - began);
      if (wanted.every((id) => window.__terminalText(`.pane-grid-cell[data-pane-id="${id}"]`)?.includes(`pane ${id}`))) resolve({ handler, frame, all: Math.round(performance.now() - began) });
      else requestAnimationFrame(look);
    };
    look();
  }), ids);
  const alone = async (id) => {
    await page.locator(`.pane-button[data-pane-id="${id}"]`).click();
    await terminalHolds(page, "#terminal-xterm", `pane ${id}`);
  };

  // The first opening, from one of the tab's panes shown alone, its layout held back.
  await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
  await terminalHolds(page, "#terminal-xterm", "pane w1:p1");
  assert.deepEqual(spawned, ["w1:p1"]);
  const from = sockets.length;
  const held = Promise.withResolvers();
  await page.route("**/api/panes/*/layout", async (route) => { await held.promise; await route.continue(); });
  await row.click();
  await until(() => sockets.slice(from).filter((socket) => socket.ready).length === ids.length, "every cell's socket signs in while the layout is read");
  assert.ok(sockets.slice(from).every((socket) => socket.sent.every((frame) => frame.type !== "attach")), "none attaches before the layout");
  const answered = page.waitForResponse((response) => response.url().endsWith("/layout"));
  held.resolve();
  await answered;
  await page.unroute("**/api/panes/*/layout");
  await cellsShow();
  assert.deepEqual([...spawned].sort(), ids, "the pane shown alone moves into its cell on the attach it had");
  assert.equal(sockets.length - from, ids.length, "each cell attaches on the socket it opened while it waited");

  // To one pane alone and straight back: every attach is still there.
  await page.locator(cell("w1:p2")).locator(".pane-grid-expand").click();
  await terminalHolds(page, "#terminal-xterm", "pane w1:p2");
  await page.locator("#grid-back").click();
  await cellsShow();
  assert.equal(spawned.length, ids.length, "nothing is attached anew");

  // Left for longer, the attaches end; the tab is drawn from its last layout
  // while the new one is read, and takes that once it answers.
  await alone("w1:p9");
  await until(() => sockets.slice(from, from + ids.length).every((socket) => socket.closed), "leaving the grid closes its cells' sockets");
  await page.waitForTimeout(ATTACH_LINGER_MS + 500);
  rects.set("w1:p1", { x: 0, y: 0, width: 90, height: 20 });
  rects.set("w1:p2", { x: 90, y: 0, width: 30, height: 20 });
  const heldAgain = Promise.withResolvers();
  await page.route("**/api/panes/*/layout", async (route) => { await heldAgain.promise; await route.continue(); });
  await row.click();
  await cellsShow();
  assert.equal(spawned.length, ids.length * 2 + 1, "each pane is attached once more");
  const share = () => page.evaluate((selector) => {
    const box = document.querySelector(selector).getBoundingClientRect();
    return box.width / document.querySelector(".pane-grid:not([hidden]) .pane-grid-board").getBoundingClientRect().width;
  }, cell("w1:p1"));
  assert.ok(Math.abs(await share() - 0.5) < 0.02, "drawn as the tab last was");
  const answeredAgain = page.waitForResponse((response) => response.url().endsWith("/layout"));
  heldAgain.resolve();
  await answeredAgain;
  await page.unroute("**/api/panes/*/layout");
  await page.waitForFunction((selector) => {
    const board = document.querySelector(".pane-grid:not([hidden]) .pane-grid-board").getBoundingClientRect();
    return Math.abs(document.querySelector(selector).getBoundingClientRect().width / board.width - 0.75) < 0.02;
  }, cell("w1:p1"));

  // A mouse resting on the row: everything but the attaches.
  await alone("w1:p9");
  await page.waitForTimeout(ATTACH_LINGER_MS + 500);
  const rest = async () => {
    const before = { sockets: sockets.length, lookedUp: lookedUp.length, spawned: spawned.length };
    await row.hover();
    await until(() => sockets.slice(before.sockets).filter((socket) => socket.ready).length === ids.length, "a socket opens for each cell");
    await until(() => lookedUp.length === before.lookedUp + ids.length, "each terminal is looked up");
    assert.equal(spawned.length, before.spawned, "nothing is attached for a mouse passing");
    return before;
  };
  let before = await rest();
  await page.locator("#terminal-xterm").hover();
  await page.waitForTimeout(EXPECT_MS);
  await until(() => sockets.slice(before.sockets).every((socket) => socket.closed), "without a click the sockets are let go");
  assert.equal(spawned.length, before.spawned);
  await page.waitForTimeout(1_500);
  before = await rest();
  await row.click();
  await cellsShow();
  assert.equal(sockets.length, before.sockets + ids.length, "the cells take the sockets opened for them");
  assert.equal(lookedUp.length, before.lookedUp + ids.length, "and the terminals looked up");
  assert.equal(spawned.length, before.spawned + ids.length);
  await alone("w1:p9");

  // The times, on a page that has opened nothing yet.
  await page.waitForTimeout(ATTACH_LINGER_MS + 500);
  await page.goto(`${url}/?pane=${encodeURIComponent("w1:p1")}`);
  await terminalHolds(page, "#terminal-xterm", "pane w1:p1");
  await page.waitForTimeout(ATTACH_LINGER_MS + 500);
  const first = await timedOpen();
  await alone("w1:p9");
  const back = await timedOpen();
  await alone("w1:p9");
  await page.waitForTimeout(ATTACH_LINGER_MS + 500);
  const later = await timedOpen();
  await alone("w1:p9");
  await page.waitForTimeout(ATTACH_LINGER_MS + 500);
  await row.hover();
  await page.waitForTimeout(300);
  const rested = await timedOpen();

  // The typing after an opening: the composer first, as from any row.
  await alone("w1:p9");
  await page.waitForTimeout(ATTACH_LINGER_MS + 500);
  await row.click();
  await page.keyboard.type("hello");
  assert.equal(await page.locator("#terminal-input").inputValue(), "hello", "the composer has the typing at once");
  await page.locator("#terminal-input").fill("");
  await cellsShow();
  // Then a cell, a key every 50 ms for as long as WebGL would have been starting.
  await page.locator(`${cell("w1:p2")} .pane-grid-terminal`).click();
  const typing = await page.evaluate(async (selector) => {
    const terminal = document.querySelector(`${selector} textarea`);
    let longest = 0;
    const watch = new PerformanceObserver((list) => { for (const entry of list.getEntries()) longest = Math.max(longest, entry.duration); });
    watch.observe({ type: "longtask" });
    const waits = [];
    for (let key = 0; key < 60; key += 1) {
      const letter = String.fromCharCode(97 + key % 26);
      const before = window.__terminalText(selector).length;
      const began = performance.now();
      terminal.dispatchEvent(new InputEvent("input", { data: letter, inputType: "insertText", bubbles: true, composed: true }));
      while (window.__terminalText(selector).length === before && performance.now() - began < 2_000) await new Promise(requestAnimationFrame);
      waits.push(performance.now() - began);
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    watch.disconnect();
    waits.sort((a, b) => a - b);
    return { median: Math.round(waits[30]), longest: Math.round(waits.at(-1)), longTask: Math.round(longest) };
  }, cell("w1:p2"));
  assert.equal(typed.get("w1:p2")?.length, 60, "every key reached the pane");
  assert.equal(await page.locator('.pane-grid:not([hidden]) [data-terminal-renderer="webgl"]').count(), 0, "no cell starts WebGL for panes that write little");

  // Keys pressed in a cell before its attach is ready are kept for it.
  await alone("w1:p9");
  await page.waitForTimeout(ATTACH_LINGER_MS + 500);
  typed.clear();
  slow = 1_500;
  await row.click();
  await page.locator(`${cell("w1:p3")} .pane-grid-terminal textarea`).waitFor({ state: "attached" });
  await page.locator(`${cell("w1:p3")} .pane-grid-terminal`).click();
  await page.keyboard.type("early");
  assert.equal(typed.size, 0, "typed before the pane is attached");
  await until(() => typed.get("w1:p3") === "early", "the keys reach the pane once it is");
  slow = 0;
  assert.deepEqual(errors, []);
  console.log(`timing ms until all ${ids.length} cells show: ${JSON.stringify({ first, straightBack: back, later, rested })}`);
  console.log(`timing ms from a key to its echo in a cell: ${JSON.stringify(typing)}`);
  console.log("split open check passed");
} finally {
  await browser.close();
  attachments.close();
  await new Promise((resolve) => server.close(resolve));
}
