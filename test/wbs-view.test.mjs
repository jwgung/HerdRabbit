import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  createWbsView, renderCards, renderGantt, renderStepDetail, renderStoryPlan, renderTable, renderTaskPlan, renderTaskSteps,
} from "../public/wbs/wbs-view.js";

const LIST = JSON.parse(await readFile(new URL("./fixtures/wbs-list.json", import.meta.url), "utf8"));
const NOW = Date.parse("2026-12-14T06:10:30.000Z");

// A small DOM, as far as the WBS view touches it.
class FakeElement extends EventTarget {
  constructor(tag, document) {
    super();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = document;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.className = "";
    this.hidden = false;
    this.scrollTop = 0;
    this.ownText = "";
    this.style = { props: new Map(), setProperty(name, value) { this.props.set(name, value); } };
  }
  get dataset() {
    const data = {};
    for (const [name, value] of this.attributes) {
      if (name.startsWith("data-")) data[name.slice(5).replace(/-([a-z])/gu, (_, c) => c.toUpperCase())] = value;
    }
    return data;
  }
  get classList() { return { contains: (name) => this.className.split(/\s+/u).includes(name) }; }
  set textContent(value) { this.children = []; this.ownText = String(value); }
  get textContent() { return this.ownText + this.children.map((child) => child.textContent).join(""); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  append(...nodes) { for (const node of nodes) { node.parentNode?.removeChild(node); node.parentNode = this; this.children.push(node); } }
  removeChild(node) { this.children = this.children.filter((child) => child !== node); node.parentNode = null; }
  replaceChildren(...nodes) { for (const child of this.children) child.parentNode = null; this.children = []; this.append(...nodes); }
  remove() { this.parentNode?.removeChild(this); }
  contains(node) { for (let at = node; at; at = at.parentNode) if (at === this) return true; return false; }
  closest(selector) { for (let at = this; at; at = at.parentNode) if (at.matches(selector)) return at; return null; }
  matches(selector) {
    if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
    const attribute = selector.match(/^\[([\w-]+)\]$/u);
    if (attribute) return this.attributes.has(attribute[1]);
    return this.tagName === selector.toUpperCase();
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => { for (const child of node.children) { if (child.matches(selector)) found.push(child); walk(child); } };
    walk(this);
    return found;
  }
  focus() { this.ownerDocument.activeElement = this; }
  click() { this.dispatchEvent(Object.assign(new Event("click", { bubbles: true }), {})); }
}

function fakeDocument() {
  const document = { activeElement: null, visibilityState: "visible" };
  document.createElement = (tag) => new FakeElement(tag, document);
  return document;
}

// Clicks bubble to the view's root, which listens there.
function press(root, node) {
  const event = new Event("click");
  Object.defineProperty(event, "target", { value: node });
  root.dispatchEvent(event);
}

const all = (node, className) => node.querySelectorAll(`.${className}`);
const texts = (node, className) => all(node, className).map((item) => item.textContent);

test("the gantt has an axis, a now line, Story, Task and Step rows, and bars only for recorded time", () => {
  const document = fakeDocument();
  const gantt = renderGantt(document, LIST, { now: NOW, open: new Set(["demo-repo/task-6"]) });
  assert.ok(all(gantt, "wbs-tick").length >= 2);
  assert.equal(all(gantt, "wbs-now").length, 1);
  assert.deepEqual(texts(gantt, "wbs-story"), ["No story", "Story A: 데이터 API 전환", "Story B: 수집 성능 측정"]);
  assert.equal(all(gantt, "is-task").length, LIST.length);
  // only the open task shows its steps
  const steps = all(gantt, "is-step");
  assert.equal(steps.length, LIST[5].steps.length);
  // done green, in progress yellow, the two steps not started have no bar
  const bars = steps.map((row) => all(row, "wbs-bar").map((bar) => bar.className));
  assert.deepEqual(bars.slice(0, 5), Array(5).fill(["wbs-bar is-done"]));
  assert.deepEqual(bars[5], ["wbs-bar is-run"]);
  assert.deepEqual(bars.slice(6), [[], []]);
  // bars sit inside the range
  for (const bar of all(gantt, "wbs-bar")) {
    const left = parseFloat(bar.style.props.get("--wbs-left"));
    const width = parseFloat(bar.style.props.get("--wbs-width"));
    assert.ok(left >= 0 && left + width <= 100.001, `${left} + ${width}`);
  }
  // the task's toggle says whether it is open
  const toggles = all(gantt, "wbs-task-toggle");
  assert.deepEqual(toggles.map((button) => button.getAttribute("aria-expanded")).filter((value) => value === "true"), ["true"]);
});

test("a blocked step's bar turns red where it stopped, and its flags show", () => {
  const document = fakeDocument();
  const task = { key: "k", lifecycle: "진행", story: null, task: { title: "T" }, progress: { done: 0, total: 1 },
    attention: [{ step: "s1", flag: "needs-decision" }],
    steps: [{ id: "s1", title: "Decide", state: "BLOCKED", started_at: "2026-12-14T05:00:00.000Z", blocker: { type: "decision", reason: "A or B", since: "2026-12-14T06:00:00.000Z" }, flags: ["needs-decision"] }] };
  const gantt = renderGantt(document, [task], { now: NOW, open: new Set(["k"]) });
  assert.deepEqual(all(gantt, "wbs-bar").map((bar) => bar.className), ["wbs-bar is-span", "wbs-bar is-run", "wbs-bar is-stop"]);
  assert.deepEqual(all(gantt, "ui-badge").map((badge) => [badge.className, badge.textContent]), [
    // the task's row says what, the step's row where
    ["ui-badge is-danger", "Needs decision"], ["ui-badge is-danger", "Needs decision"],
  ]);
});

test("the table has a row per task with a stage per step, the current step, n/m and attention", () => {
  const document = fakeDocument();
  const table = renderTable(document, LIST);
  const rows = table.querySelectorAll("tr").filter((row) => row.parentNode.tagName === "TBODY" && !row.classList.contains("is-story"));
  assert.equal(rows.length, LIST.length);
  const row = rows.find((item) => item.textContent.includes("Task 6:"));
  assert.equal(all(row, "wbs-stage").length, 8);
  assert.deepEqual(all(row, "wbs-stage").map((stage) => stage.className.replace("wbs-stage ", "")), [
    "is-done", "is-done", "is-done", "is-done", "is-done", "is-run", "is-pending", "is-pending",
  ]);
  assert.ok(texts(row, "wbs-count").includes("5/8"));
  assert.equal(all(row, "wbs-current")[0].textContent, `▶${LIST[5].steps[5].title}`);
  assert.deepEqual(texts(row, "ui-badge"), LIST[5].attention.map((item) => `${item.step}: ${{ stalled: "Stalled", long: "Long-running" }[item.flag]}`));
  const finished = rows.find((item) => item.textContent.includes("Task 1:"));
  assert.match(finished.textContent, /Finished/u);
  assert.match(finished.textContent, /All steps done/u);
});

test("the table opens a task's steps under it, and a step's record beside it", async () => {
  const document = fakeDocument();
  const closed = renderTable(document, LIST);
  assert.equal(all(closed, "is-step").length, 0);
  const toggles = all(closed, "wbs-task-toggle");
  assert.equal(toggles.length, LIST.length);
  assert.ok(toggles.every((button) => button.tagName === "BUTTON" && button.getAttribute("aria-expanded") === "false"));
  const open = renderTable(document, LIST, { open: new Set(["demo-repo/task-6"]), selected: { key: "demo-repo/task-6", step: LIST[5].steps[5].id } });
  const steps = all(open, "is-step");
  assert.equal(steps.length, 8);
  assert.deepEqual(steps.map((row) => all(row, "wbs-mark")[0].textContent), ["✓", "✓", "✓", "✓", "✓", "▶", "○", "○"]);
  assert.equal(all(steps[0], "wbs-count")[0].textContent, "40m");
  assert.equal(steps[5].className, "is-step is-selected");
  assert.ok(all(steps[5], "ui-badge").length >= 1, "the step's flags");
  assert.equal(all(open, "wbs-task-toggle").find((button) => button.dataset.key === "demo-repo/task-6").getAttribute("aria-expanded"), "true");

  // in the view: every task starts folded, a press opens it, a press again folds, a step opens the side panel
  const { view } = viewFor();
  view.show();
  await settle();
  const root = view.root;
  press(root, all(root, "settings-choice").find((button) => button.dataset.mode === "table"));
  assert.equal(all(root, "wbs-table").length, 1);
  assert.equal(all(root, "is-step").length, 0, "no Task is open at first");
  const task6 = () => all(root, "wbs-task-toggle").find((button) => button.dataset.key === "demo-repo/task-6");
  press(root, task6());
  assert.equal(task6().getAttribute("aria-expanded"), "true");
  assert.equal(all(root, "is-step").length, 8);
  press(root, task6());
  assert.equal(task6().getAttribute("aria-expanded"), "false");
  assert.equal(all(root, "is-step").length, 0);
  press(root, task6());
  press(root, all(root, "wbs-step-open").find((button) => button.dataset.key === "demo-repo/task-6" && button.dataset.step === LIST[5].steps[5].id));
  const side = all(root, "wbs-side")[0];
  assert.equal(side.hidden, false);
  assert.equal(all(side, "wbs-step-title").length, 1);
  assert.equal(all(root, "wbs-table").length, 1, "the table stays beside it");
  press(root, all(root, "wbs-close")[0]);
  assert.equal(all(root, "wbs-side")[0].hidden, true);
});

test("a story's plan lists its tasks, and a task's plan its issue, intent, revisions and every step", () => {
  const document = fakeDocument();
  const storyTasks = LIST.filter((task) => task.story === LIST[5].story);
  const story = renderStoryPlan(document, LIST[5].story, storyTasks, { close: true });
  assert.equal(all(story, "wbs-step-title")[0].textContent, LIST[5].story);
  const items = all(story, "wbs-plan-item");
  assert.equal(items.length, storyTasks.length);
  const item6 = items.find((item) => item.dataset.key === "demo-repo/task-6");
  assert.equal(item6.tagName, "BUTTON");
  assert.equal(item6.dataset.action, "plan");
  assert.match(item6.textContent, /5\/8/u);
  assert.equal(all(item6, "wbs-intent")[0].textContent, LIST[5].intent);
  assert.ok(all(item6, "ui-badge").length >= 1, "the task's flags");
  assert.equal(all(story, "wbs-close").length, 1);

  const task = { ...LIST[5], revision: 3, pending_revisions: [{ id: "r" }, { id: "s" }] };
  const plan = renderTaskPlan(document, task, { back: "Story", close: true });
  assert.equal(all(plan, "wbs-back").length, 1);
  assert.equal(all(plan, "wbs-link")[0].getAttribute("href"), "https://example.com/issues/6");
  const sections = all(plan, "wbs-section").map((section) => section.textContent);
  assert.equal(sections[0], `Intent${LIST[5].intent}`);
  assert.equal(sections[1], "RevisionsRevision 3 · 2 pending revisions");
  const steps = all(plan, "wbs-plan-step");
  assert.equal(steps.length, 8);
  const decide = LIST[5].steps[5];
  const open = all(steps[5], "wbs-plan-step-open")[0];
  assert.equal(open.dataset.action, "step");
  assert.equal(open.dataset.step, decide.id);
  assert.equal(all(steps[5], "wbs-plan-step-id")[0].textContent, decide.id);
  if (decide.detail) assert.match(steps[5].textContent, new RegExp(decide.detail.slice(0, 10), "u"));
  if (decide.verify) assert.match(steps[5].textContent, /Done when: /u);
  if (decide.agent) assert.match(steps[5].textContent, new RegExp(`Agent ${decide.agent}`, "u"));
  // only http(s) issue links
  const unsafe = renderTaskPlan(document, { ...LIST[5], task: { ...LIST[5].task, issue_url: "javascript:alert(1)" } });
  assert.equal(all(unsafe, "wbs-link").length, 0);
});

test("on a desktop a story or a task name opens its plan beside the gantt, and the plan opens a step", async () => {
  const { view } = viewFor();
  view.show();
  await settle();
  const root = view.root;
  const side = () => all(root, "wbs-side")[0];
  // the arrow folds, the name opens the plan: two buttons
  const toggle6 = () => all(root, "wbs-task-toggle").find((button) => button.dataset.key === "demo-repo/task-6");
  const plan6 = all(root, "wbs-plan-open").find((button) => button.dataset.key === "demo-repo/task-6");
  assert.notEqual(toggle6(), plan6);
  assert.equal(toggle6().getAttribute("aria-expanded"), "false", "a Task in progress is folded at first too");
  assert.equal(LIST[5].lifecycle, "진행");
  press(root, plan6);
  assert.equal(side().hidden, false);
  assert.equal(side().getAttribute("aria-label"), "Task plan");
  assert.equal(toggle6().getAttribute("aria-expanded"), "false", "opening the plan leaves the steps as they were");
  press(root, toggle6());
  assert.equal(toggle6().getAttribute("aria-expanded"), "true", "the arrow opens a Task in progress");
  press(root, toggle6());
  assert.equal(toggle6().getAttribute("aria-expanded"), "false");
  assert.equal(all(side(), "wbs-plan-step").length, 8);

  press(root, all(root, "wbs-story-open").find((button) => button.dataset.story === LIST[5].story));
  assert.equal(side().getAttribute("aria-label"), "Story plan");
  press(root, all(side(), "wbs-plan-item").find((item) => item.dataset.key === "demo-repo/task-6"));
  assert.equal(side().getAttribute("aria-label"), "Task plan");
  assert.equal(all(side(), "wbs-back")[0].textContent, "‹Story");
  press(root, all(side(), "wbs-plan-step-open")[5]);
  assert.equal(side().getAttribute("aria-label"), "Step");
  // drawn again (a poll, a relayout), what is open stays open
  view.relayout();
  view.relayout();
  assert.equal(side().getAttribute("aria-label"), "Step");
  assert.equal(all(side(), "wbs-back")[0].textContent, "‹Plan");
  assert.equal(all(side(), "wbs-back")[0].textContent, "‹Plan");
  press(root, all(side(), "wbs-back")[0]);
  assert.equal(side().getAttribute("aria-label"), "Task plan");
  press(root, all(side(), "wbs-back")[0]);
  assert.equal(side().getAttribute("aria-label"), "Story plan");
  press(root, all(side(), "wbs-close")[0]);
  assert.equal(side().hidden, true);

  // the table's names open the same plans
  press(root, all(root, "settings-choice").find((button) => button.dataset.mode === "table"));
  press(root, all(all(root, "wbs-table")[0], "wbs-plan-open").find((button) => button.dataset.key === "demo-repo/task-6"));
  assert.equal(side().getAttribute("aria-label"), "Task plan");
  press(root, all(all(root, "wbs-table")[0], "wbs-story-open")[0]);
  assert.equal(side().getAttribute("aria-label"), "Story plan");
});

test("a phone opens a story's plan from its heading, and a task's steps show its intent and plan", async () => {
  const { view } = viewFor({ compact: true });
  view.show();
  await settle();
  const root = view.root;
  press(root, all(root, "wbs-story-open").find((button) => button.dataset.story === LIST[5].story));
  assert.equal(all(root, "wbs-plan-item").length, LIST.filter((task) => task.story === LIST[5].story).length);
  assert.equal(all(root, "wbs-back")[0].textContent, "‹Tasks");
  press(root, all(root, "wbs-plan-item").find((item) => item.dataset.key === "demo-repo/task-6"));
  assert.equal(all(root, "wbs-plan-step").length, 8);
  press(root, all(root, "wbs-back")[0]);
  press(root, all(root, "wbs-back")[0]);
  assert.equal(all(root, "wbs-card").length, LIST.length);

  press(root, all(root, "wbs-card").find((card) => card.dataset.key === "demo-repo/task-6"));
  assert.equal(all(root, "wbs-intent")[0].textContent, LIST[5].intent);
  const toggle = () => all(root, "wbs-plan-toggle")[0];
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  assert.equal(all(root, "wbs-plan-step").length, 0);
  press(root, toggle());
  assert.equal(toggle().getAttribute("aria-expanded"), "true");
  assert.equal(all(root, "wbs-plan-step").length, 8);
  // the title opens the Task's plan; back returns to its Steps
  press(root, all(root, "wbs-plan-open")[0]);
  assert.equal(all(root, "wbs-step-row").length, 0);
  assert.equal(all(root, "wbs-back")[0].textContent, "‹Steps");
  press(root, all(root, "wbs-back")[0]);
  assert.equal(all(root, "wbs-step-row").length, 8);
});

test("a Task shows its issue number and pull request: links beside a name, text inside a button, the state in full only on its own screens, nothing when it has none", () => {
  const document = fakeDocument();
  const withIssue = LIST.find((task) => task.key === "demo-repo/task-2"); // issue 2, pull request 102 open
  const merged = LIST.find((task) => task.key === "demo-repo/task-1"); // no issue, pull request 101 merged
  const none = LIST.find((task) => task.key === "demo-repo/task-4"); // pull_request: null
  const older = { ...LIST.find((task) => task.key === "demo-repo/task-5") };
  delete older.pull_request; // output from before the field existed
  const tasks = [merged, withIssue, none, older];
  const refs = (root, key) => all(root, "wbs-refs").filter((node) => node.parentNode.children.some((child) => child.dataset?.key === key));

  // gantt and table: the name is a button of its own, so the numbers are links beside it
  for (const root of [renderGantt(document, tasks, { now: NOW }), renderTable(document, tasks)]) {
    const [issue, pr] = refs(root, "demo-repo/task-2")[0].children;
    assert.deepEqual([issue.tagName, issue.textContent, issue.getAttribute("href")], ["A", "#2", "https://example.com/issues/2"]);
    assert.deepEqual([pr.tagName, pr.textContent, pr.getAttribute("href"), pr.className], ["A", "PR #102", "https://example.com/pull/102", "wbs-ref is-pr tone-run"]);
    assert.deepEqual(refs(root, "demo-repo/task-1")[0].children.map((node) => node.textContent), ["PR #101"]);
    assert.equal(refs(root, "demo-repo/task-4")[0]?.children.map((node) => node.textContent).join() ?? "#4", "#4", "an issue, no pull request");
    assert.equal(refs(root, "demo-repo/task-5")[0]?.children.map((node) => node.textContent).join(), "#5", "older output still draws");
  }

  // a card is one button: text, no links in it
  const cards = renderCards(document, tasks);
  const card = all(cards, "wbs-card").find((button) => button.dataset.key === "demo-repo/task-2");
  assert.equal(all(card, "wbs-refs")[0].textContent, "#2PR #102");
  assert.equal(card.querySelectorAll("a").length, 0);
  assert.equal(all(cards, "wbs-card").find((button) => button.dataset.key === "demo-repo/task-1").querySelectorAll("a").length, 0);

  // a row says the state by colour (and its title); a bare number for a state it does not know
  assert.equal(refs(renderTable(document, tasks), "demo-repo/task-1")[0].children[0].getAttribute("title"), "Pull request #101, merged");
  const draft = { ...withIssue, key: "k-draft", pull_request: { number: 5, state: "DRAFT", url: null } };
  const [, draftRef] = refs(renderTable(document, [draft]), "k-draft")[0].children;
  assert.deepEqual([draftRef.tagName, draftRef.textContent, draftRef.className], ["SPAN", "PR #5", "wbs-ref is-pr tone-unknown"]);

  // the Task's own screens: the links
  for (const render of [renderTaskSteps, renderTaskPlan]) {
    const screen = render(document, withIssue);
    const links = all(screen, "wbs-link");
    assert.deepEqual(links.map((link) => [link.textContent, link.getAttribute("href")]),
      [["Issue #2", "https://example.com/issues/2"], ["PR #102 Open", "https://example.com/pull/102"]]);
    assert.equal(all(render(document, merged), "wbs-link").map((link) => link.textContent).join(), "PR #101 Merged");
    assert.equal(all(render(document, older), "wbs-link").map((link) => link.textContent).join(), "Issue #5");
  }
});

test("an issue address without /issues/N is an Issue link without a number, and a pull request address is not an issue", () => {
  const document = fakeDocument();
  const base = LIST.find((task) => task.key === "demo-repo/task-4");
  for (const render of [renderTaskSteps, renderTaskPlan]) {
    const notion = render(document, { ...base, pull_request: null, task: { issue_url: "https://www.notion.so/ws/Task-abc123" } });
    assert.deepEqual(all(notion, "wbs-link").map((link) => [link.textContent, link.getAttribute("href")]), [["Issue", "https://www.notion.so/ws/Task-abc123"]]);
    const pull = render(document, { ...base, pull_request: null, task: { issue_url: "https://github.com/o/r/pull/9" } });
    assert.deepEqual(all(pull, "wbs-link").map((link) => link.textContent), ["Issue"], "still a link, but no number");
    assert.equal(all(render(document, { ...base, pull_request: null, task: {} }), "wbs-link").length, 0);
  }
  // a row has no number for either
  const row = renderTable(document, [{ ...base, pull_request: null, task: { issue_url: "https://github.com/o/r/pull/9" } }]);
  assert.equal(all(row, "wbs-refs").length, 0);
});

test("a phone shows task cards, then a task's steps, then one step's record", () => {
  const document = fakeDocument();
  const cards = renderCards(document, LIST);
  const buttons = all(cards, "wbs-card");
  assert.equal(buttons.length, LIST.length);
  const card = buttons.find((button) => button.dataset.key === "demo-repo/task-6");
  assert.equal(card.tagName, "BUTTON");
  assert.match(card.textContent, /5\/8/u);
  assert.equal(all(card, "wbs-stage").length, 8);
  assert.match(all(card, "wbs-card-current")[0].textContent, new RegExp(LIST[5].steps[5].title, "u"));
  assert.deepEqual(texts(card, "ui-badge"), LIST[5].attention.map((item) => `${item.step}: ${{ stalled: "Stalled", long: "Long-running" }[item.flag]}`));

  const steps = renderTaskSteps(document, LIST[5]);
  assert.equal(all(steps, "wbs-back").length, 1);
  const rows = all(steps, "wbs-step-row");
  assert.equal(rows.length, 8);
  assert.deepEqual(rows.map((row) => all(row, "wbs-mark")[0].textContent), ["✓", "✓", "✓", "✓", "✓", "▶", "○", "○"]);
  assert.equal(all(rows[0], "wbs-count")[0].textContent, "40m");
  assert.equal(all(rows[5], "wbs-mark")[0].getAttribute("aria-label"), "In progress");
  assert.equal(all(steps, "wbs-link")[0].getAttribute("href"), "https://example.com/issues/6");

  const step = { ...LIST[5].steps[5], detail: "Do the thing", verify: "Tests pass", blocker: { type: "external", reason: "Waiting on <API>", since: "2026-12-14T06:00:00.000Z" }, note: "a note", attempts: 2 };
  const detail = renderStepDetail(document, LIST[5], step, { now: NOW });
  const sections = all(detail, "wbs-section").map((section) => section.textContent);
  assert.equal(sections[0], "Blocked becauseWaiting on something outside: Waiting on <API>");
  assert.equal(sections[1], "DetailsDo the thing");
  assert.equal(sections[2], "Done whenTests pass");
  assert.match(sections[3], /^Record/u);
  assert.match(sections[3], /Notea note/u);
  assert.match(sections[3], /Attempts2/u);
  const empty = renderStepDetail(document, LIST[5], LIST[5].steps[7], { now: NOW });
  assert.match(empty.textContent, /No details recorded\./u);
  assert.match(empty.textContent, /No check recorded\./u);
});

test("the WBS files are served and cached with the app, and the Chat button can say WBS", async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
  const [server, worker, page] = await Promise.all([read("../src/http-server.mjs"), read("../public/sw.js"), read("../public/index.html")]);
  for (const path of ["/wbs/wbs-model.js", "/wbs/wbs-view.js", "/wbs/wbs-view.css"]) {
    assert.ok(server.includes(`["${path}", { path: \`\${PUBLIC_DIR}${path}\``), `${path} is served`);
    assert.match(worker, new RegExp(`"${path.replace(/[.]/gu, "\\.")}\\?v=`, "u"), `${path} is in the app shell`);
  }
  assert.match(page, /<link rel="stylesheet" href="\/wbs\/wbs-view\.css\?v=[^"]+" \/>/u);
  assert.match(page, /<button id="lens-chat"[\s\S]*?<svg class="lens-icon lens-icon-wbs"[\s\S]*?<span class="lens-label">Chat<\/span>/u);
});

test("over a WBS or htop a box takes the composer's place, and a wbs pane's tab is named WBS", async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
  const [styles, page, lens, chat, views, icons] = await Promise.all([
    read("../public/styles.css"), read("../public/index.html"), read("../public/app/chat-lens.js"), read("../public/chat/chat-view.js"),
    read("../public/app/pane-views.js"), read("../public/app/agent-icons.js"),
  ]);
  // nothing typed reaches the program's keys, and the panel keeps its height
  assert.match(styles, /body:is\(\[data-lens-view="wbs"\], \[data-lens-view="htop"\]\) \.input-composer \{\s*display: none;/u);
  assert.match(styles, /body:is\(\[data-lens-view="wbs"\], \[data-lens-view="htop"\]\) \.composer-closed \{\s*display: flex;/u);
  assert.match(styles, /\.composer-closed-text \{[^}]*height: var\(--composer-row-height\);/u);
  assert.match(page, /<form id="input-form"[\s\S]*?<div id="composer-closed"[\s\S]*?<button id="composer-show-terminal"[^>]*type="button">Show terminal<\/button>[\s\S]*?<\/form>/u);
  assert.match(lens, /composerShowTerminal\.addEventListener\("click", \(\) => \{\s*chatLens\.showTerminal\(\);/u);
  // what the lens shows goes on <body>, "terminal" over the terminal
  assert.match(lens, /onLensChange: \(lens, paneId, previous, kind\) => \{[\s\S]*?document\.body\.dataset\.lensView = kind \?\? "terminal";/u);
  // a pane turning from a chat into a WBS (or back) in the same lens is a change too
  assert.match(chat, /shownKind !== reported\.kind/u);
  assert.match(views, /const named = view === "wbs" \? "WBS" : view === "htop" \? "htop" : null;/u);
  assert.match(views, /label: named \?\? paneDisplayTitle/u);
  assert.match(views, /kind: named \? view : paneAgentKind/u);
  assert.match(icons, /wbs: \{ strokes:/u);
});

test("words from the record go in as text, never as markup", async () => {
  const source = await readFile(new URL("../public/wbs/wbs-view.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/u);
  const document = fakeDocument();
  const cards = renderCards(document, LIST);
  assert.ok(texts(cards, "wbs-name").includes("Task 6: 라우트 구현 <b>6</b>"));
});

function viewFor({ compact = false, answer = () => ({ tasks: LIST }) } = {}) {
  const document = fakeDocument();
  const ticks = [];
  const availability = [];
  const asked = [];
  const view = createWbsView({
    paneId: "w1:p1", document, compact: () => compact, now: () => NOW,
    fetchJson: async (path) => { asked.push(path); return answer(); },
    onAvailability: (value) => availability.push(value),
    timers: { setInterval: (fn, ms) => { ticks.push({ fn, ms }); return ticks.length; }, clearInterval: (id) => { ticks[id - 1].cleared = true; } },
  });
  return { document, view, ticks, availability, asked };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the view polls only while shown, and says whether the pane has a WBS", async () => {
  const { view, ticks, availability, asked } = viewFor();
  await view.refresh();
  assert.deepEqual(asked, ["/api/panes/w1%3Ap1/wbs"]);
  assert.deepEqual(availability, [{ available: true }]);
  assert.equal(ticks.length, 0, "a hidden view does not poll");
  view.show();
  await settle();
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].ms, 5_000);
  ticks[0].fn();
  await settle();
  assert.equal(asked.length, 3);
  view.hide();
  assert.equal(ticks[0].cleared, true);

  const gone = viewFor({ answer: () => { throw Object.assign(new Error("no"), { code: "wbs_unavailable", details: { reason: "not_wbs" } }); } });
  await gone.view.refresh();
  assert.deepEqual(gone.availability, [{ available: false, reason: "not_wbs" }]);
});

test("a wide view switches between gantt and table, and a step opens beside it", async () => {
  const { view } = viewFor();
  view.show();
  await settle();
  const root = view.root;
  assert.equal(root.dataset.layout, "wide");
  assert.equal(all(root, "wbs-gantt").length, 1);
  const table = all(root, "settings-choice").find((button) => button.dataset.mode === "table");
  press(root, table);
  assert.equal(all(root, "wbs-gantt").length, 0);
  assert.equal(all(root, "wbs-table").length, 1);
  assert.equal(table.getAttribute("aria-pressed"), "true");
  press(root, all(root, "settings-choice").find((button) => button.dataset.mode === "gantt"));
  assert.equal(all(root, "wbs-step-open").length, 0, "every Task starts folded");
  press(root, all(root, "wbs-task-toggle").find((button) => button.dataset.key === "demo-repo/task-6"));
  const step = all(root, "wbs-step-open")[0];
  press(root, step);
  const side = all(root, "wbs-side")[0];
  assert.equal(side.hidden, false);
  assert.equal(all(side, "wbs-step-title").length, 1);
  press(root, all(root, "wbs-close")[0]);
  assert.equal(all(root, "wbs-side")[0].hidden, true);
  // a finished task opens on a press
  const toggle = all(root, "wbs-task-toggle").find((button) => button.dataset.key === "demo-repo/task-1");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  press(root, toggle);
  assert.equal(all(root, "wbs-task-toggle").find((button) => button.dataset.key === "demo-repo/task-1").getAttribute("aria-expanded"), "true");
});

test("a phone goes from cards to a task's steps to a step, and back", async () => {
  const { view } = viewFor({ compact: true });
  view.show();
  await settle();
  const root = view.root;
  assert.equal(root.dataset.layout, "compact");
  assert.equal(all(root, "wbs-modes")[0].hidden, true, "no gantt on a phone");
  press(root, all(root, "wbs-card").find((card) => card.dataset.key === "demo-repo/task-6"));
  assert.equal(all(root, "wbs-step-row").length, 8);
  press(root, all(root, "wbs-step-row")[5]);
  assert.equal(all(root, "wbs-step").length, 1);
  press(root, all(root, "wbs-back")[0]);
  assert.equal(all(root, "wbs-step-row").length, 8);
  press(root, all(root, "wbs-back")[0]);
  assert.equal(all(root, "wbs-card").length, LIST.length);
});

test("a failed poll keeps what was shown and says so", async () => {
  let fail = false;
  const { view } = viewFor({ answer: () => { if (fail) throw new Error("offline"); return { tasks: LIST }; } });
  view.show();
  await settle();
  fail = true;
  await view.refresh();
  assert.equal(all(view.root, "wbs-gantt").length, 1);
  assert.equal(all(view.root, "wbs-status")[0].textContent, "Couldn't update the WBS. Trying again shortly.");
});

test("a wide gantt zooms, moves and goes back to its automatic time, by buttons and keys", async () => {
  const { view } = viewFor();
  view.show();
  await settle();
  const root = view.root;
  const zoom = all(root, "wbs-zoom")[0];
  assert.equal(zoom.hidden, false);
  const button = (which) => all(root, "wbs-zoom-button").find((node) => node.dataset.mode === which);
  const width = () => all(root, "wbs-zoom-width")[0].textContent;
  const axis = () => texts(root, "wbs-tick").join(" ");
  const auto = [width(), axis()];
  assert.equal(button("auto").getAttribute("aria-pressed"), "true");
  press(root, button("in"));
  assert.equal(width(), "6h", "the fixture's automatic range is a little over 6h; one step in is 6h");
  assert.equal(button("auto").getAttribute("aria-pressed"), "false");
  const zoomed = axis();
  assert.notEqual(zoomed, auto[1]);
  press(root, button("earlier"));
  assert.notEqual(axis(), zoomed, "moved earlier");
  assert.equal(width(), "6h");
  press(root, button("auto"));
  assert.deepEqual([width(), axis()], auto);
  // the TUI's keys, on the gantt
  const key = (name) => {
    const event = new Event("keydown");
    Object.defineProperty(event, "target", { value: all(root, "wbs-gantt")[0] });
    Object.defineProperty(event, "key", { value: name });
    root.dispatchEvent(event);
  };
  key("-");
  assert.equal(width(), "12h");
  key("ArrowLeft");
  assert.notEqual(axis(), auto[1]);
  key("0");
  assert.deepEqual([width(), axis()], auto);
  // only over the gantt
  press(root, all(root, "settings-choice").find((node) => node.dataset.mode === "table"));
  assert.equal(all(root, "wbs-zoom")[0].hidden, true);
});

test("a phone has no gantt time controls", async () => {
  const { view } = viewFor({ compact: true });
  view.show();
  await settle();
  assert.equal(all(view.root, "wbs-zoom")[0].hidden, true);
});

test("the renderers have delete buttons only when asked, and a card's is beside it, not inside", () => {
  const document = fakeDocument();
  for (const draw of [renderGantt.bind(null, document, LIST, { now: NOW }), renderTable.bind(null, document, LIST), renderCards.bind(null, document, LIST)]) {
    assert.equal(all(draw(), "wbs-remove").length, 0);
  }
  const buttons = (node) => all(node, "wbs-remove");
  const gantt = renderGantt(document, LIST, { now: NOW, canRemove: true });
  assert.equal(buttons(gantt).filter((node) => node.dataset.key).length, LIST.length);
  assert.deepEqual(buttons(gantt).filter((node) => node.dataset.story !== undefined).map((node) => node.dataset.story),
    ["", "Story A: 데이터 API 전환", "Story B: 수집 성능 측정"]);
  const table = renderTable(document, LIST, { canRemove: true });
  assert.equal(buttons(table).length, LIST.length + 3);
  const cards = renderCards(document, LIST, { canRemove: true });
  assert.equal(buttons(cards).length, LIST.length + 3);
  for (const button of buttons(cards)) {
    assert.equal(button.tagName, "BUTTON");
    assert.equal(button.dataset.action, "remove");
    assert.equal(button.getAttribute("type"), "button");
    assert.match(button.getAttribute("aria-label"), /^Delete record/u);
    for (let at = button.parentNode; at; at = at.parentNode) assert.notEqual(at.tagName, "BUTTON", "a button inside a button");
  }
  assert.match(buttons(gantt)[1].getAttribute("aria-label"), /^Delete record of Task 1/u);
});

function removableView({ compact = false, canRemove = true, sure = true, postJson, list = LIST } = {}) {
  const document = fakeDocument();
  const posted = [];
  const asked = [];
  let tasks = list;
  const view = createWbsView({
    paneId: "w1:p1", document, compact: () => compact, now: () => NOW,
    fetchJson: async () => ({ tasks, canRemove }),
    postJson: postJson ?? (async (path, body) => {
      posted.push({ path, body });
      tasks = tasks.filter((task) => !body.keys.includes(task.key));
      return { removed: body.keys.map((key) => ({ key, lifecycle: "" })), refused: [] };
    }),
    confirm: (text) => { asked.push(text); return typeof sure === "function" ? sure(asked.length) : sure; },
    timers: { setInterval: () => 1, clearInterval() {} },
  });
  return { view, posted, asked, document };
}

const removeButton = (root, data) => all(root, "wbs-remove").find((node) => Object.entries(data).every(([name, value]) => node.dataset[name] === value));

test("a finished Task's record is deleted after a confirmation, and the list is read again", async () => {
  const { view, posted, asked } = removableView();
  view.show();
  await settle();
  press(view.root, removeButton(view.root, { key: "demo-repo/task-1" }));
  await settle();
  assert.deepEqual(asked, ["Delete the record of Task 1: 라우트 구현 <b>1</b>?"]);
  assert.deepEqual(posted, [{ path: "/api/panes/w1%3Ap1/wbs/remove", body: { keys: ["demo-repo/task-1"], force: false } }]);
  assert.equal(removeButton(view.root, { key: "demo-repo/task-1" }), undefined, "gone from the list");
  assert.equal(all(view.root, "wbs-status")[0].getAttribute("data-error"), "false");
});

test("a Story's delete counts its Tasks, warns about Tasks in progress and sends force", async () => {
  const { view, posted, asked } = removableView();
  view.show();
  await settle();
  press(view.root, removeButton(view.root, { story: "Story B: 수집 성능 측정" }));
  await settle();
  assert.deepEqual(asked, ["Delete the records of 1 Task in Story Story B: 수집 성능 측정?", "Includes 1 Task in progress. Delete it anyway?"]);
  assert.deepEqual(posted[0].body, { keys: ["demo-repo/task-9"], force: true });
  press(view.root, removeButton(view.root, { story: "Story A: 데이터 API 전환" }));
  await settle();
  assert.match(asked[2], /^Delete the records of 7 Tasks in Story Story A/u);
  assert.equal(asked[3], "Includes 7 Tasks in progress. Delete them anyway?");
  assert.equal(posted[1].body.keys.length, 7);
  assert.equal(posted[1].body.force, true);
});

test("a declined confirmation sends nothing; a view whose server cannot remove has no buttons", async () => {
  const declined = removableView({ sure: false });
  declined.view.show();
  await settle();
  press(declined.view.root, removeButton(declined.view.root, { key: "demo-repo/task-1" }));
  await settle();
  assert.equal(declined.asked.length, 1);
  assert.deepEqual(declined.posted, []);
  const none = removableView({ canRemove: false });
  none.view.show();
  await settle();
  assert.equal(all(none.view.root, "wbs-remove").length, 0);
});

test("a phone's cards have delete buttons that press through to the same request", async () => {
  const { view, posted } = removableView({ compact: true });
  view.show();
  await settle();
  press(view.root, removeButton(view.root, { key: "demo-repo/task-1" }));
  await settle();
  assert.deepEqual(posted[0].body.keys, ["demo-repo/task-1"]);
});

test("what the script refused, and a failed request, are said in the status line", async () => {
  const refusing = removableView({ postJson: async () => ({ removed: [], refused: [{ key: "demo-repo/task-1", reason: "in_progress" }] }) });
  refusing.view.show();
  await settle();
  press(refusing.view.root, removeButton(refusing.view.root, { key: "demo-repo/task-1" }));
  await settle();
  const status = all(refusing.view.root, "wbs-status")[0];
  assert.equal(status.textContent, "Not deleted: demo-repo/task-1 (in progress)");
  assert.equal(status.getAttribute("data-error"), "true");

  const failing = removableView({ postJson: async () => { throw Object.assign(new Error("x"), { code: "wbs_unavailable", details: { reason: "wbs_no_remove" } }); } });
  failing.view.show();
  await settle();
  press(failing.view.root, removeButton(failing.view.root, { key: "demo-repo/task-1" }));
  await settle();
  assert.equal(all(failing.view.root, "wbs-status")[0].textContent, "This wbs cannot delete records yet.");
});

test("Tasks in progress are asked about a second time, and only a yes to that sends force", async () => {
  // no second question without one in progress, and no force
  const finished = removableView();
  finished.view.show();
  await settle();
  press(finished.view.root, removeButton(finished.view.root, { key: "demo-repo/task-1" }));
  await settle();
  assert.equal(finished.asked.length, 1);
  assert.equal(finished.posted[0].body.force, false);

  // a no to the second question deletes nothing
  const backedOut = removableView({ sure: (count) => count < 2 });
  backedOut.view.show();
  await settle();
  press(backedOut.view.root, removeButton(backedOut.view.root, { key: "demo-repo/task-2" }));
  await settle();
  assert.equal(backedOut.asked.length, 2);
  assert.deepEqual(backedOut.posted, []);

  // a no to the first one does not reach the second
  const declined = removableView({ sure: false });
  declined.view.show();
  await settle();
  press(declined.view.root, removeButton(declined.view.root, { key: "demo-repo/task-2" }));
  await settle();
  assert.equal(declined.asked.length, 1);
});

test("in progress is the record's own lifecycle, as the script says it", async () => {
  const list = LIST.slice(0, 3).map((task, index) => ({ ...task, lifecycle: ["종료", "진행", "in-progress"][index], story: null }));
  const { view, posted, asked } = removableView({ list });
  view.show();
  await settle();
  press(view.root, removeButton(view.root, { key: list[2].key }));
  await settle();
  assert.equal(asked.length, 1, "another word is not in progress");
  assert.equal(posted[0].body.force, false);
  press(view.root, removeButton(view.root, { key: list[1].key }));
  await settle();
  assert.equal(asked.length, 3);
  assert.equal(posted[1].body.force, true);
});

test("a poll that brings nothing new does not draw the rows again", async () => {
  for (const canRemove of [false, true]) {
    const { view } = removableView({ canRemove });
    view.show();
    await settle();
    const row = all(view.root, "wbs-gantt-row")[1];
    assert.ok(row);
    await view.refresh();
    await view.refresh();
    assert.equal(all(view.root, "wbs-gantt-row")[1], row, `the same row stays (canRemove ${canRemove})`);
  }
});

test("a WBS on screen outlasts two not_wbs answers in a row, and the third says the pane has none", async () => {
  const notWbs = () => { throw Object.assign(new Error("no"), { code: "wbs_unavailable", details: { reason: "not_wbs" } }); };
  const answers = [() => ({ tasks: LIST }), notWbs, notWbs, () => ({ tasks: LIST }), notWbs, notWbs, notWbs];
  let index = 0;
  const { view, availability } = viewFor({ answer: () => answers[index++]() });
  view.show();
  await settle();
  const cards = () => all(view.root, "wbs-gantt").length + all(view.root, "wbs-card").length;
  for (let i = 1; i < answers.length; i++) await view.refresh();
  assert.deepEqual(availability, [{ available: true }, { available: true }, { available: false, reason: "not_wbs" }]);
  assert.ok(cards() > 0, "what was shown is not cleared by the view itself");

  // before any list, a not_wbs says so at once
  const first = viewFor({ answer: notWbs });
  await first.view.refresh();
  assert.deepEqual(first.availability, [{ available: false, reason: "not_wbs" }]);
});
