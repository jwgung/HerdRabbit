// Browser check of a view split with as many tiles as it may have (MAX_TILES):
// all of them attach and show their panes, drawn with the DOM while the panes
// write little, keys pressed in one reach it, a reload brings them all back,
// one taken out leaves the rest, a window too small for them shows names in
// place of terminals nobody could read (and sizes no pane to a sliver), and a
// phone has a tab for each. Prints how long the opening took until every tile
// showed its pane, how long a key took to show, and the longest the page was
// held up meanwhile; the times are the machine's and are not checked.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { ATTACH_LINGER_MS, PaneAttachments } from "../src/pane-attachments.mjs";
import { MIN_ATTACH_COLS, MIN_ATTACH_ROWS } from "../public/pane-grid.js";
import { MAX_TILES, VIEW_SPLITS_STORAGE_KEY, addTile, evenTree } from "../public/view-split.js";
import { probeTerminals, terminalHolds } from "./terminal-probe.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
// A tab for each pane; the last is no tile.
const ids = Array.from({ length: MAX_TILES }, (_, index) => `w1:p${index + 1}`);
const alone = `w1:p${MAX_TILES + 1}`;
const panes = [...ids, alone].map((pane_id, index) => ({ pane_id, tab_id: `w1:t${index + 1}`, workspace_id: "w1", cwd: `/work/${index + 1}`, agent_status: "idle" }));
// Rows of four: each row's first under the one before, the others beside it.
let tree = null;
for (let at = 4; at < ids.length; at += 4) tree = addTile(tree, ids[at - 4], ids[at], "down");
for (let at = 0; at < ids.length; at += 1) if (at % 4) tree = addTile(tree, ids[at - 1], ids[at], "right");
tree = evenTree(tree);

const herdr = {
  async snapshot() {
    return {
      workspaces: [{ workspace_id: "w1", label: "Platform" }],
      tabs: panes.map((pane, index) => ({ tab_id: pane.tab_id, workspace_id: "w1", label: `Tab ${index + 1}` })),
      panes: panes.map((pane) => ({ ...pane })), agents: [],
    };
  },
  async readPane() { return "$ "; },
  async sendText() {},
  async sendKeys() {},
};
const sizes = [];
const typed = new Map();
const attachments = new PaneAttachments({
  log: () => {},
  options: { lingerMs: ATTACH_LINGER_MS },
  resolveTerminal: async (paneId) => {
    await delay(25);
    return { command: "herdr", args: ["terminal", "attach", paneId], env: {}, terminalId: paneId, cols: 80, rows: 24 };
  },
  spawnPty: ({ args, cols, rows, onData, onExit }) => {
    const paneId = args[2];
    sizes.push([cols, rows]);
    let ended = false;
    let exit;
    const exited = new Promise((resolve) => { exit = resolve; });
    const draw = () => setTimeout(() => { if (!ended) onData(`\x1b[?1049h\x1b[H\x1b[2Jpane ${paneId}.${typed.get(paneId) ?? ""}`); }, 15);
    draw();
    return {
      exited, pause() {}, resume() {},
      write(data) { typed.set(paneId, (typed.get(paneId) ?? "") + data); onData(data); },
      resize(...size) { sizes.push(size); draw(); },
      kill() { ended = true; setTimeout(() => { exit(); onExit(0); }, 25); },
    };
  },
});
const { server } = createHerdrHttpServer({ herdr, attachments, logger: { info() {}, error() {} } });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ args: ["--no-sandbox"] });
const open = async (options) => {
  const context = await browser.newContext({ serviceWorkers: "block", ...options });
  await probeTerminals(context);
  await context.addInitScript(([key, value]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); },
    [VIEW_SPLITS_STORAGE_KEY, JSON.stringify({ splits: [{ id: 1, tree, focus: ids[0] }] })]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${url}/?pane=${encodeURIComponent(alone)}`);
  return { context, page, errors };
};
const tile = (id) => `.pane-grid.is-view .pane-grid-cell[data-pane-id="${id}"]`;
const allShow = (page, wanted) => Promise.all(wanted.map((id) => terminalHolds(page, tile(id), `pane ${id}.`)));
try {
  {
    const { context, page, errors } = await open({ viewport: { width: 1600, height: 1000 } });
    await terminalHolds(page, "#terminal-xterm", `pane ${alone}.`);
    const all = await page.evaluate((wanted) => new Promise((resolve) => {
      const began = performance.now();
      document.querySelector(`.pane-button[data-pane-id="${wanted[0]}"]`).click();
      const look = () => {
        if (wanted.every((id) => window.__terminalText(`.pane-grid.is-view .pane-grid-cell[data-pane-id="${id}"]`)?.includes(`pane ${id}.`))) resolve(Math.round(performance.now() - began));
        else requestAnimationFrame(look);
      };
      look();
    }), ids);
    const last = ids.at(-1);
    await page.locator(`${tile(last)} .pane-grid-terminal`).click();
    const typing = await page.evaluate(async (selector) => {
      const terminal = document.querySelector(`${selector} textarea`);
      let longTask = 0;
      const watch = new PerformanceObserver((list) => { for (const entry of list.getEntries()) longTask = Math.max(longTask, Math.round(entry.duration)); });
      watch.observe({ type: "longtask" });
      const waits = [];
      for (let key = 0; key < 40; key += 1) {
        const before = window.__terminalText(selector);
        const began = performance.now();
        terminal.dispatchEvent(new InputEvent("input", { data: "x", inputType: "insertText", bubbles: true, composed: true }));
        while (window.__terminalText(selector) === before && performance.now() - began < 2_000) await new Promise(requestAnimationFrame);
        waits.push(Math.round(performance.now() - began));
        await new Promise((resolve) => { setTimeout(resolve, 50); });
      }
      watch.disconnect();
      waits.sort((a, b) => a - b);
      return { median: waits[20], longest: waits.at(-1), longTask };
    }, tile(last));
    assert.equal(typed.get(last), "x".repeat(40), "every key reached the pane");
    assert.equal(await page.locator('.pane-grid.is-view [data-terminal-renderer="webgl"]').count(), 0, "no tile starts WebGL");
    console.log(`timing ms with ${MAX_TILES} tiles: ${JSON.stringify({ all, key: typing })}`);

    await page.reload();
    await allShow(page, ids);
    await page.locator(`${tile(last)} .pane-grid-remove`).click();
    await page.locator(tile(last)).waitFor({ state: "detached" });
    await allShow(page, ids.slice(0, -1));
    assert.deepEqual(errors, []);
    await context.close();
  }
  await delay(ATTACH_LINGER_MS + 500);
  {
    // No tile here has room for MIN_ATTACH_ROWS under its header.
    const { context, page, errors } = await open({ viewport: { width: 900, height: 420 } });
    await terminalHolds(page, "#terminal-xterm", `pane ${alone}.`);
    sizes.length = 0;
    await page.locator(`.pane-button[data-pane-id="${ids[0]}"]`).click();
    await terminalHolds(page, tile(ids[0]), "pane");
    assert.equal(await page.locator(".pane-grid.is-view .pane-grid-cell").count(), MAX_TILES);
    assert.equal(await page.locator(".pane-grid.is-view .pane-grid-cell.is-tiny").count(), MAX_TILES - 1, "all but the focused one show their names");
    assert.equal(await page.locator(".pane-grid.is-view .xterm").count(), 1);
    assert.ok(sizes.every(([cols, rows]) => cols >= MIN_ATTACH_COLS && rows >= MIN_ATTACH_ROWS), `no pane is sized to a sliver: ${JSON.stringify(sizes)}`);
    // Given room, they attach.
    await page.setViewportSize({ width: 1600, height: 1000 });
    await allShow(page, ids);
    assert.deepEqual(errors, []);
    await context.close();
  }
  {
    const { context, page, errors } = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await page.locator("#mobile-sidebar-open").click();
    await page.locator(`.pane-button[data-pane-id="${ids[0]}"]`).click();
    await page.locator("#pane-tabs .ui-tab").first().waitFor({ state: "visible" });
    assert.equal(await page.locator("#pane-tabs .ui-tab").count(), MAX_TILES, "a tab per tile");
    await page.locator(`#pane-tabs .ui-tab[data-pane-id="${ids.at(-1)}"]`).click();
    await terminalHolds(page, "#terminal-xterm", `pane ${ids.at(-1)}.`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "the page does not grow wider than the phone");
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log("full view split check passed");
} finally {
  await browser.close();
  attachments.close();
  await new Promise((resolve) => server.close(resolve));
}
