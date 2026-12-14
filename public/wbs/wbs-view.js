// The WBS lens: a pane running `wbs` (plan-status's TUI) drawn from
// plan-status's own record (GET /api/panes/:id/wbs, src/wbs.mjs) instead of
// the terminal's characters. A wide screen shows a gantt (the default) or a
// table; a phone shows Task cards, a Task's Steps, and one Step's record.
// Read only: nothing here writes to the record.
//
// Every word from the record is put in as text, never as markup.
//
// createWbsView() makes one pane's view with the face the Chat lens gives its
// chats (chat-view.js): root, show, hide, refresh, destroy, visible. The chat
// lens places it where a conversation would go.
import {
  blockerText, clockText, currentStep, formatMinutes, ganttRange, isActiveTask, lifecycleLabel, placeSpan,
  stepMinutes, stepSegments, stepStateLabel, stepSymbol, stepTone, storyGroups, taskAttention, taskLink,
  taskProgress, taskSpan, taskSteps, taskTitle, taskTone, timeTicks,
} from "./wbs-model.js?v=1.4.70";

// How often the view on screen asks again.
export const WBS_REFRESH_MS = 5_000;
// Drawn again at least this often with unchanged data, so "now" moves on.
const REDRAW_MS = 60_000;
const NO_STORY = "No story";

function el(document, tag, { className, text, attrs } = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (value !== undefined && value !== null && value !== false) node.setAttribute(name, value === true ? "" : String(value));
  }
  return node;
}

// The badges of what needs a look: one per flag (with the Step it is on).
function attentionBadges(document, task, { withStep = true } = {}) {
  const box = el(document, "span", { className: "wbs-badges" });
  const shown = new Set();
  for (const item of taskAttention(task)) {
    const word = withStep && item.step ? `${item.step}: ${item.label}` : item.label;
    if (shown.has(word)) continue;
    shown.add(word);
    box.append(el(document, "span", {
      className: item.tone === "danger" ? "ui-badge is-danger" : "ui-badge",
      text: word,
      attrs: { title: item.stepTitle ? `${item.stepTitle}: ${item.label}` : item.label },
    }));
  }
  return box;
}

function stepBadges(document, step) {
  const box = el(document, "span", { className: "wbs-badges" });
  for (const flag of Array.isArray(step?.flags) ? step.flags : []) {
    const item = taskAttention({ steps: [step], attention: [{ step: step.id, flag }] })[0];
    box.append(el(document, "span", { className: item.tone === "danger" ? "ui-badge is-danger" : "ui-badge", text: item.label }));
  }
  return box;
}

// One cell per Step, coloured by its state: the Task's stages at a glance.
export function stageBar(document, task) {
  const steps = taskSteps(task);
  const { text } = taskProgress(task);
  const bar = el(document, "span", { className: "wbs-stages", attrs: { role: "img", "aria-label": `${text} steps done` } });
  for (const step of steps) {
    bar.append(el(document, "span", { className: `wbs-stage is-${stepTone(step)}`, attrs: { title: `${step.title ?? step.id}: ${stepStateLabel(step)}` } }));
  }
  return bar;
}

function stepMark(document, step) {
  return el(document, "span", {
    className: `wbs-mark is-${stepTone(step)}`,
    text: stepSymbol(step),
    attrs: { role: "img", "aria-label": stepStateLabel(step), title: stepStateLabel(step) },
  });
}

function storyHeading(document, story, tag = "h3") {
  return el(document, tag, { className: "wbs-story", text: story ?? NO_STORY });
}

function percent(fraction) {
  return `${(fraction * 100).toFixed(3)}%`;
}

function placed(node, place) {
  node.style.setProperty("--wbs-left", percent(place.left));
  node.style.setProperty("--wbs-width", percent(place.width));
  return node;
}

// --- the gantt ---------------------------------------------------------------
// Story, Task and Step rows; Steps only under the Tasks open (`open`: keys).
export function renderGantt(document, tasks, { now, open = new Set(), selected = null } = {}) {
  const range = ganttRange(tasks, now);
  const gantt = el(document, "div", { className: "wbs-gantt" });
  const ticks = timeTicks(range);
  const head = el(document, "div", { className: "wbs-gantt-row is-axis" });
  const axis = el(document, "div", { className: "wbs-track" });
  for (const tick of ticks) {
    const mark = el(document, "span", { className: "wbs-tick", text: tick.label });
    mark.style.setProperty("--wbs-left", percent(tick.left));
    axis.append(mark);
  }
  head.append(el(document, "div", { className: "wbs-gantt-label", text: "Task / Step" }), axis);
  gantt.append(head);
  const grid = el(document, "div", { className: "wbs-gantt-lines", attrs: { "aria-hidden": "true" } });
  for (const tick of ticks) {
    const line = el(document, "span", { className: "wbs-gridline" });
    line.style.setProperty("--wbs-left", percent(tick.left));
    grid.append(line);
  }
  const nowAt = placeSpan(range, now, now);
  if (nowAt) {
    const line = el(document, "span", { className: "wbs-now", attrs: { title: "Now" } });
    line.style.setProperty("--wbs-left", percent(nowAt.left));
    grid.append(line);
  }
  gantt.append(grid);

  for (const group of storyGroups(tasks)) {
    const storyRow = el(document, "div", { className: "wbs-gantt-row is-story" });
    storyRow.append(storyHeading(document, group.story, "div"));
    gantt.append(storyRow);
    for (const task of group.tasks) {
      const expanded = open.has(task.key);
      const row = el(document, "div", { className: `wbs-gantt-row is-task tone-${taskTone(task)}` });
      const label = el(document, "button", {
        className: "wbs-gantt-label wbs-task-toggle",
        attrs: { type: "button", "data-action": "toggle", "data-key": task.key, "aria-expanded": String(expanded) },
      });
      label.append(el(document, "span", { className: "wbs-caret", text: expanded ? "▾" : "▸", attrs: { "aria-hidden": "true" } }),
        el(document, "span", { className: "wbs-name", text: taskTitle(task) }),
        el(document, "span", { className: "wbs-count", text: taskProgress(task).text }));
      if (!isActiveTask(task) && lifecycleLabel(task)) label.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
      // the Step each flag is on shows in its own row
      label.append(attentionBadges(document, task, { withStep: false }));
      const track = el(document, "div", { className: "wbs-track" });
      const span = taskSpan(task, now);
      const place = span && placeSpan(range, span.start, span.end);
      if (place) track.append(placed(el(document, "span", { className: "wbs-bar is-span" }), place));
      row.append(label, track);
      gantt.append(row);
      if (!expanded) continue;
      for (const step of taskSteps(task)) {
        const stepRow = el(document, "div", { className: `wbs-gantt-row is-step${selected?.key === task.key && selected?.step === step.id ? " is-selected" : ""}` });
        const stepLabel = el(document, "button", {
          className: "wbs-gantt-label wbs-step-open",
          attrs: { type: "button", "data-action": "step", "data-key": task.key, "data-step": step.id },
        });
        stepLabel.append(stepMark(document, step), el(document, "span", { className: "wbs-name", text: step.title ?? step.id }));
        const minutes = stepMinutes(step);
        if (minutes !== null) stepLabel.append(el(document, "span", { className: "wbs-count", text: formatMinutes(minutes) }));
        stepLabel.append(stepBadges(document, step));
        const stepTrack = el(document, "div", { className: "wbs-track" });
        for (const segment of stepSegments(step, now)) {
          const where = placeSpan(range, segment.start, segment.end);
          if (where) stepTrack.append(placed(el(document, "span", { className: `wbs-bar is-${segment.tone}` }), where));
        }
        stepRow.append(stepLabel, stepTrack);
        gantt.append(stepRow);
      }
    }
  }
  return gantt;
}

// --- the table -------------------------------------------------------------
// One row per Task; a Task pressed opens its Steps under it (`open`: keys, as
// the gantt's), and a Step pressed opens its record beside the table.
export function renderTable(document, tasks, { open = new Set(), selected = null } = {}) {
  const table = el(document, "table", { className: "wbs-table" });
  const head = el(document, "thead");
  const headRow = el(document, "tr");
  for (const name of ["Task", "Steps", "Current step", "Done", "Attention"]) headRow.append(el(document, "th", { text: name, attrs: { scope: "col" } }));
  head.append(headRow);
  table.append(head);
  for (const group of storyGroups(tasks)) {
    const body = el(document, "tbody");
    const storyRow = el(document, "tr", { className: "is-story" });
    const storyCell = el(document, "th", { attrs: { colspan: "5", scope: "colgroup" } });
    storyCell.append(storyHeading(document, group.story, "span"));
    storyRow.append(storyCell);
    body.append(storyRow);
    for (const task of group.tasks) {
      const expanded = open.has(task.key);
      const row = el(document, "tr", { className: `is-task tone-${taskTone(task)}` });
      const name = el(document, "th", { attrs: { scope: "row" } });
      const toggle = el(document, "button", {
        className: "wbs-task-toggle",
        attrs: { type: "button", "data-action": "toggle", "data-key": task.key, "aria-expanded": String(expanded) },
      });
      toggle.append(el(document, "span", { className: "wbs-caret", text: expanded ? "▾" : "▸", attrs: { "aria-hidden": "true" } }),
        el(document, "span", { className: "wbs-name", text: taskTitle(task) }));
      name.append(toggle);
      if (!isActiveTask(task) && lifecycleLabel(task)) name.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
      const stages = el(document, "td");
      stages.append(stageBar(document, task));
      const current = currentStep(task);
      const currentCell = el(document, "td");
      const currentText = el(document, "span", { className: "wbs-current" });
      if (current) currentText.append(stepMark(document, current), el(document, "span", { text: current.title ?? current.id }));
      else currentText.append(el(document, "span", { className: "wbs-muted", text: "All steps done" }));
      currentCell.append(currentText);
      const attention = el(document, "td");
      attention.append(attentionBadges(document, task));
      row.append(name, stages, currentCell, el(document, "td", { className: "wbs-count", text: taskProgress(task).text }), attention);
      body.append(row);
      if (!expanded) continue;
      for (const step of taskSteps(task)) {
        const stepRow = el(document, "tr", { className: `is-step${selected?.key === task.key && selected?.step === step.id ? " is-selected" : ""}` });
        const cell = el(document, "td", { attrs: { colspan: "5" } });
        const button = el(document, "button", {
          className: "wbs-step-open",
          attrs: { type: "button", "data-action": "step", "data-key": task.key, "data-step": step.id },
        });
        button.append(stepMark(document, step), el(document, "span", { className: "wbs-name", text: step.title ?? step.id }));
        const minutes = stepMinutes(step);
        if (minutes !== null) button.append(el(document, "span", { className: "wbs-count", text: formatMinutes(minutes) }));
        button.append(stepBadges(document, step));
        cell.append(button);
        stepRow.append(cell);
        body.append(stepRow);
      }
    }
    table.append(body);
  }
  return table;
}

// --- a phone ----------------------------------------------------------------
// Task cards by Story: the current step, n/m, the stages and what needs a look.
export function renderCards(document, tasks) {
  const list = el(document, "div", { className: "wbs-cards" });
  for (const group of storyGroups(tasks)) {
    const section = el(document, "section", { className: "wbs-card-group" });
    section.append(storyHeading(document, group.story));
    const items = el(document, "ul", { className: "wbs-card-list" });
    for (const task of group.tasks) {
      const item = el(document, "li");
      const card = el(document, "button", { className: `wbs-card tone-${taskTone(task)}`, attrs: { type: "button", "data-action": "task", "data-key": task.key } });
      const top = el(document, "span", { className: "wbs-card-top" });
      top.append(el(document, "span", { className: "wbs-name", text: taskTitle(task) }));
      if (!isActiveTask(task) && lifecycleLabel(task)) top.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
      const current = currentStep(task);
      const now = el(document, "span", { className: "wbs-card-current" });
      if (current) now.append(stepMark(document, current), el(document, "span", { text: current.title ?? current.id }));
      else now.append(el(document, "span", { className: "wbs-muted", text: "All steps done" }));
      const progress = el(document, "span", { className: "wbs-card-progress" });
      progress.append(stageBar(document, task), el(document, "span", { className: "wbs-count", text: taskProgress(task).text }));
      card.append(top, now, progress);
      if (taskAttention(task).length) card.append(attentionBadges(document, task));
      item.append(card);
      items.append(item);
    }
    section.append(items);
    list.append(section);
  }
  return list;
}

function backButton(document, text) {
  const button = el(document, "button", { className: "text-button wbs-back", attrs: { type: "button", "data-action": "back" } });
  button.append(el(document, "span", { text: "‹", attrs: { "aria-hidden": "true" } }), el(document, "span", { text }));
  return button;
}

// One Task's Steps: each with its state, how long it took, and its flags.
export function renderTaskSteps(document, task, { back = true } = {}) {
  const box = el(document, "div", { className: "wbs-task" });
  if (back) box.append(backButton(document, "Tasks"));
  const head = el(document, "div", { className: "wbs-task-head" });
  head.append(el(document, "h3", { className: "wbs-task-title", text: taskTitle(task) }));
  const meta = el(document, "p", { className: "wbs-task-meta" });
  meta.append(el(document, "span", { className: "wbs-count", text: `${taskProgress(task).text} steps done` }));
  if (lifecycleLabel(task)) meta.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
  const link = taskLink(task);
  if (link) meta.append(el(document, "a", { className: "wbs-link", text: "Issue", attrs: { href: link, target: "_blank", rel: "noopener noreferrer" } }));
  head.append(meta, stageBar(document, task));
  box.append(head);
  const list = el(document, "ul", { className: "wbs-step-list" });
  for (const step of taskSteps(task)) {
    const item = el(document, "li");
    const row = el(document, "button", { className: "wbs-step-row", attrs: { type: "button", "data-action": "step", "data-key": task.key, "data-step": step.id } });
    row.append(stepMark(document, step), el(document, "span", { className: "wbs-name", text: step.title ?? step.id }));
    const minutes = stepMinutes(step);
    row.append(el(document, "span", { className: "wbs-count", text: minutes === null ? "" : formatMinutes(minutes) }));
    if (Array.isArray(step.flags) && step.flags.length) row.append(stepBadges(document, step));
    item.append(row);
    list.append(item);
  }
  box.append(list);
  return box;
}

// One Step: what it is, when it counts as done, why it is blocked, and what
// was recorded of it.
export function renderStepDetail(document, task, step, { now, back = "Steps", close = false } = {}) {
  const box = el(document, "div", { className: "wbs-step" });
  const top = el(document, "div", { className: "wbs-step-top" });
  if (back) top.append(backButton(document, back));
  if (close) top.append(el(document, "button", { className: "text-button wbs-close", text: "Close", attrs: { type: "button", "data-action": "close" } }));
  box.append(top);
  box.append(el(document, "p", { className: "wbs-step-task", text: taskTitle(task) }));
  const title = el(document, "h3", { className: "wbs-step-title" });
  title.append(stepMark(document, step), el(document, "span", { text: step.title ?? step.id }));
  box.append(title);
  const state = el(document, "p", { className: "wbs-step-state" });
  const minutes = stepMinutes(step);
  state.append(el(document, "span", { text: [stepStateLabel(step), minutes === null ? "" : formatMinutes(minutes)].filter(Boolean).join(" · ") }), stepBadges(document, step));
  box.append(state);
  const section = (heading, body, className = "") => {
    const part = el(document, "section", { className: `wbs-section ${className}`.trim() });
    part.append(el(document, "h4", { text: heading }));
    if (typeof body === "string") part.append(el(document, "p", { className: "wbs-text", text: body }));
    else part.append(body);
    box.append(part);
  };
  const blocker = blockerText(step.blocker);
  if (blocker) section("Blocked because", [blocker.kind, blocker.reason].filter(Boolean).join(": "), "is-danger");
  section("Details", typeof step.detail === "string" && step.detail ? step.detail : "No details recorded.");
  section("Done when", typeof step.verify === "string" && step.verify ? step.verify : "No check recorded.");
  const record = el(document, "dl", { className: "wbs-record" });
  const add = (name, value) => {
    if (value === null || value === undefined || value === "") return;
    record.append(el(document, "dt", { text: name }), el(document, "dd", { text: value }));
  };
  add("Step", step.id);
  add("Started", clockText(step.started_at, now));
  add("Finished", clockText(step.finished_at, now));
  add("Failed", clockText(step.failed_at, now));
  if (step.blocker?.since) add("Blocked since", clockText(step.blocker.since, now));
  add("Agent", typeof step.agent === "string" ? step.agent : "");
  if (Number.isFinite(step.attempts) && step.attempts > 0) add("Attempts", String(step.attempts));
  if (Array.isArray(step.depends_on) && step.depends_on.length) add("After", step.depends_on.join(", "));
  add("Note", typeof step.note === "string" ? step.note : "");
  section("Record", record);
  return box;
}

// --- the view ---------------------------------------------------------------
// `fetchJson(path)` answers the payload or throws an error with `code` and
// `details` (api-client.js). `compact()` says whether the screen is a
// phone's. `onAvailability({ available, reason })` hears whether the pane
// has a WBS to show.
export function createWbsView({ paneId, document = globalThis.document, fetchJson, compact = () => false,
  onAvailability = () => {}, now = () => Date.now(), refreshMs = WBS_REFRESH_MS,
  timers = { setInterval: (...args) => globalThis.setInterval(...args), clearInterval: (id) => globalThis.clearInterval(id) } }) {
  const root = el(document, "div", { className: "wbs-pane", attrs: { "data-pane-id": paneId } });
  root.hidden = true;
  const toolbar = el(document, "div", { className: "wbs-toolbar" });
  const heading = el(document, "h2", { className: "wbs-heading", text: "WBS" });
  const modes = el(document, "div", { className: "settings-choices wbs-modes", attrs: { role: "group", "aria-label": "WBS view" } });
  const modeButtons = new Map();
  for (const [mode, label] of [["gantt", "Gantt"], ["table", "Table"]]) {
    const button = el(document, "button", { className: "settings-choice", text: label, attrs: { type: "button", "data-action": "mode", "data-mode": mode } });
    modeButtons.set(mode, button);
    modes.append(button);
  }
  const status = el(document, "p", { className: "wbs-status", attrs: { role: "status" } });
  toolbar.append(heading, modes, status);
  const body = el(document, "div", { className: "wbs-body", attrs: { tabindex: "-1" } });
  const detail = el(document, "aside", { className: "wbs-side", attrs: { "aria-label": "Step" } });
  detail.hidden = true;
  const main = el(document, "div", { className: "wbs-main" });
  main.append(body, detail);
  root.append(toolbar, main);

  let tasks = null;
  let loaded = "";
  let error = null;
  let visible = false;
  let timer = null;
  let pending = null;
  let drawnAt = 0;
  let mode = "gantt";
  // A phone's place: the cards, one Task's Steps, or one Step.
  let screen = { task: null, step: null };
  // The gantt's open Tasks: the user's choice, else open while in progress.
  const toggled = new Map();
  let wide = { key: null, step: null };

  const findTask = (key) => tasks?.find((task) => task?.key === key) ?? null;
  const findStep = (task, id) => taskSteps(task).find((step) => step.id === id) ?? null;

  function openKeys() {
    return new Set((tasks ?? []).filter((task) => toggled.get(task.key) ?? isActiveTask(task)).map((task) => task.key));
  }

  // The element that had the focus, found again after a redraw by what it does.
  function focusKey() {
    const active = document.activeElement;
    if (!active || !root.contains?.(active) || !active.dataset?.action) return null;
    return [active.dataset.action, active.dataset.key ?? "", active.dataset.step ?? "", active.dataset.mode ?? ""];
  }

  function refocus(key) {
    if (!key) return;
    const [action, task, step, which] = key;
    const match = [...root.querySelectorAll("[data-action]")].find((node) => node.dataset.action === action &&
      (node.dataset.key ?? "") === task && (node.dataset.step ?? "") === step && (node.dataset.mode ?? "") === which);
    match?.focus({ preventScroll: true });
  }

  function draw() {
    drawnAt = now();
    const phone = compact();
    root.setAttribute("data-layout", phone ? "compact" : "wide");
    modes.hidden = phone;
    for (const [name, button] of modeButtons) button.setAttribute("aria-pressed", String(name === mode));
    status.textContent = error ? error : tasks ? `Updated ${clockText(new Date(drawnAt).toISOString(), drawnAt)}` : "Loading WBS…";
    status.setAttribute("data-error", String(Boolean(error)));
    if (tasks === null) return;
    const keep = focusKey();
    const scroll = body.scrollTop;
    const time = now();
    let content;
    let side = null;
    if (!tasks.length) {
      content = el(document, "p", { className: "wbs-empty", text: "No plans recorded yet." });
    } else if (phone) {
      const task = screen.task ? findTask(screen.task) : null;
      const step = task && screen.step ? findStep(task, screen.step) : null;
      if (task && step) content = renderStepDetail(document, task, step, { now: time });
      else if (task) content = renderTaskSteps(document, task);
      else content = renderCards(document, tasks);
      if (!task) screen = { task: null, step: null };
    } else {
      content = mode === "table" ? renderTable(document, tasks, { open: openKeys(), selected: wide })
        : renderGantt(document, tasks, { now: time, open: openKeys(), selected: wide });
      const task = wide.key ? findTask(wide.key) : null;
      const step = task && wide.step ? findStep(task, wide.step) : null;
      if (step) side = renderStepDetail(document, task, step, { now: time, back: null, close: true });
    }
    body.replaceChildren(content);
    detail.hidden = side === null;
    detail.replaceChildren(...(side ? [side] : []));
    body.scrollTop = scroll;
    refocus(keep);
  }

  // A phone moved to another screen: from its top, with the focus on it.
  function moved() {
    draw();
    body.scrollTop = 0;
    body.focus?.({ preventScroll: true });
  }

  root.addEventListener("click", (event) => {
    const target = event.target?.closest?.("[data-action]");
    if (!target || !root.contains?.(target)) return;
    const { action, key, step, mode: which } = target.dataset;
    if (action === "mode" && (which === "gantt" || which === "table")) { mode = which; draw(); }
    else if (action === "toggle") { toggled.set(key, !openKeys().has(key)); draw(); }
    else if (action === "task") { screen = { task: key, step: null }; moved(); }
    else if (action === "step" && compact()) { screen = { task: key, step }; moved(); }
    else if (action === "step") { wide = wide.key === key && wide.step === step ? { key: null, step: null } : { key, step }; draw(); }
    else if (action === "close") { wide = { key: null, step: null }; draw(); }
    else if (action === "back") { screen = screen.step ? { task: screen.task, step: null } : { task: null, step: null }; moved(); }
  });

  async function load() {
    try {
      const payload = await fetchJson(`/api/panes/${encodeURIComponent(paneId)}/wbs`);
      const next = Array.isArray(payload?.tasks) ? payload.tasks.filter((task) => task && typeof task === "object") : [];
      const text = JSON.stringify(next);
      const changed = text !== loaded || error !== null;
      tasks = next;
      loaded = text;
      error = null;
      onAvailability({ available: true });
      if (visible && (changed || now() - drawnAt >= REDRAW_MS)) draw();
    } catch (failure) {
      const reason = failure?.details?.reason ?? (failure?.code === "wbs_unavailable" ? "not_wbs" : null);
      if (reason === "not_wbs" || reason === "wbs_missing" || tasks === null) {
        onAvailability({ available: false, reason: reason ?? "wbs_failed" });
        return;
      }
      // what was shown stays, with what went wrong
      error = "Couldn't update the WBS. Trying again shortly.";
      if (visible) draw();
    }
  }

  function refresh() {
    if (pending) return pending;
    pending = load().finally(() => { pending = null; });
    return pending;
  }

  return {
    kind: "wbs",
    paneId,
    root,
    show() {
      visible = true;
      root.hidden = false;
      draw();
      void refresh();
      if (timer === null) {
        timer = timers.setInterval(() => {
          if (document.visibilityState === "hidden") return;
          void refresh();
        }, refreshMs);
      }
    },
    hide() {
      visible = false;
      root.hidden = true;
      if (timer !== null) timers.clearInterval(timer);
      timer = null;
    },
    get visible() { return visible; },
    // the chat lens's `check` asks once to learn whether the pane has a WBS
    refresh() { return refresh(); },
    // what a chat has that a WBS has not
    setAgent() {},
    setStatus() {},
    sent() { return null; },
    unsent() {},
    pend() { return null; },
    answered() {},
    agentText: "",
    waitingPlan: false,
    // the screen changed between a phone's and a desktop's
    relayout() { if (visible) draw(); },
    destroy() {
      if (timer !== null) timers.clearInterval(timer);
      timer = null;
      root.remove();
    },
  };
}
