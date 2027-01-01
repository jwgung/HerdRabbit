// The WBS lens: a pane running `wbs` (plan-status's TUI) drawn from
// plan-status's own record (GET /api/panes/:id/wbs, src/wbs.mjs) instead of
// the terminal's characters. A wide screen shows a table; a phone shows Task
// cards, a Task's Steps, and one Step's record.
// It reads the record and only deletes: a Task's or a Story's records go
// through plan-status's `remove` (POST /api/panes/:id/wbs/remove), after a
// confirmation, when the server says it can (`canRemove`).
//
// Every word from the record is put in as text, never as markup.
//
// createWbsView() makes one pane's view with the face the Chat lens gives its
// chats (chat-view.js): root, show, hide, refresh, destroy, visible. The chat
// lens places it where a conversation would go.
import {
  blockerText, clockText, currentStep, formatMinutes, isActiveTask, lifecycleLabel,
  stepMinutes, stepStateLabel, stepSymbol, stepTone, storyGroups, taskAttention, taskIssueNumber, taskLink, taskPullRequest,
  taskProgress, taskSteps, taskTitle, taskTone,
} from "./wbs-model.js?v=1.4.86";

// How often the view on screen asks again.
export const WBS_REFRESH_MS = 5_000;
// How many not_wbs answers in a row a WBS on screen outlasts; the next one
// says the pane has no WBS.
export const WBS_NOT_WBS_TOLERATED = 2;
// Drawn again at least this often with unchanged data, so "now" moves on.
const REDRAW_MS = 60_000;
const NO_STORY = "No story";
// A Task's `lifecycle` in progress, as plan-status's list prints it.
const IN_PROGRESS = "\u{C9C4}\u{D589}"; // the source keeps to English text; this is the Korean word for "in progress"
// How long what a delete left undeleted stays in the status line.
const NOTICE_MS = 20_000;
const REFUSED_TEXT = { in_progress: "in progress", not_found: "not found", error: "could not delete" };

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

// A Story's name opens its plan: the Tasks in it.
function storyHeading(document, story, tag = "h3", { canRemove = false } = {}) {
  const heading = el(document, tag, { className: "wbs-story" });
  heading.append(el(document, "button", {
    className: "wbs-story-open",
    text: story ?? NO_STORY,
    attrs: { type: "button", "data-action": "story", "data-story": story ?? "" },
  }));
  if (canRemove) heading.append(removeButton(document, `Delete records of Story ${story ?? NO_STORY}`, { "data-story": story ?? "" }));
  return heading;
}

// The delete button of a Task (data-key) or a Story (data-story): a small
// icon button; what it asks is in `label`. It is never inside another button.
function removeButton(document, label, data) {
  const button = el(document, "button", {
    className: "wbs-remove",
    attrs: { type: "button", "data-action": "remove", "aria-label": label, title: label, ...data },
  });
  button.append(el(document, "span", { text: "🗑", attrs: { "aria-hidden": "true" } }));
  return button;
}

// A Task's issue and pull request as the page shows them, one place for every
// screen: [{ kind, text, full, href, title }] ("#12" / "PR #34", and "Issue #12" /
// "PR #34 Merged" in full), the issue first. Nothing for a Task without them
// (older plan-status output has no pull_request). The state of a pull request
// is its tone's colour in a row, and its word in the Task's own screens.
function taskRefList(task) {
  const list = [];
  const issue = taskIssueNumber(task);
  const pr = taskPullRequest(task);
  if (issue !== null) list.push({ kind: "issue", text: `#${issue}`, full: `Issue #${issue}`, href: taskLink(task), title: `Issue #${issue}`, tone: "" });
  if (pr) {
    const text = `PR #${pr.number}`;
    list.push({ kind: "pr", text, full: pr.label ? `${text} ${pr.label}` : text, href: pr.url, title: pr.label ? `Pull request #${pr.number}, ${pr.label.toLowerCase()}` : `Pull request #${pr.number}`, tone: pr.tone });
  }
  return list;
}

// One of them as a link (when it has an address and links are allowed here:
// not inside a button) or as text. `full`: the words of the Task's own screens.
function refNode(document, ref, { links = true, full = false, className = "wbs-ref" } = {}) {
  const link = links && ref.href;
  return el(document, link ? "a" : "span", {
    className: `${className} is-${ref.kind}${ref.tone ? ` tone-${ref.tone}` : ""}`,
    text: full ? ref.full : ref.text,
    attrs: { href: link ? ref.href : null, target: link ? "_blank" : null, rel: link ? "noopener noreferrer" : null, title: ref.title, "aria-label": full ? null : ref.full === ref.text ? null : ref.title },
  });
}

// The small numbers beside a Task's name in a row or card. Links where the row
// is not itself a button; plain text inside one.
function taskRefs(document, task, { links = true } = {}) {
  const list = taskRefList(task);
  if (!list.length) return null;
  const refs = el(document, "span", { className: "wbs-refs" });
  for (const ref of list) refs.append(refNode(document, ref, { links }));
  return refs;
}

// The issue and pull request links of a Task's own screen, into its meta line.
// An issue link whose address has no /issues/N (a Notion page, say) is still
// there, as "Issue".
function appendTaskLinks(document, meta, task) {
  const list = taskRefList(task);
  const href = taskLink(task);
  if (href && !list.some((ref) => ref.kind === "issue")) list.unshift({ kind: "issue", text: "Issue", full: "Issue", href, title: "Issue", tone: "" });
  for (const ref of list) {
    if (ref.href || ref.kind === "pr") meta.append(refNode(document, ref, { full: true, className: "wbs-link wbs-ref" }));
  }
}

// A Task row's head: the arrow folds its Steps, the name opens its plan.
function taskHead(document, task, expanded, { canRemove = false } = {}) {
  const toggle = el(document, "button", {
    className: "wbs-task-toggle",
    text: expanded ? "▾" : "▸",
    attrs: { type: "button", "data-action": "toggle", "data-key": task.key, "aria-expanded": String(expanded), "aria-label": `Steps of ${taskTitle(task)}` },
  });
  const plan = el(document, "button", { className: "wbs-plan-open", attrs: { type: "button", "data-action": "plan", "data-key": task.key } });
  plan.append(el(document, "span", { className: "wbs-name", text: taskTitle(task) }));
  const refs = taskRefs(document, task);
  const head = refs ? [toggle, plan, refs] : [toggle, plan];
  if (canRemove) head.push(removeButton(document, `Delete record of ${taskTitle(task)}`, { "data-key": task.key }));
  return head;
}

// --- the table -------------------------------------------------------------
// One row per Task; a Task's arrow opens its Steps under it (`open`: keys), and a Step pressed opens its record beside the table.
export function renderTable(document, tasks, { open = new Set(), selected = null, canRemove = false } = {}) {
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
    storyCell.append(storyHeading(document, group.story, "span", { canRemove }));
    storyRow.append(storyCell);
    body.append(storyRow);
    for (const task of group.tasks) {
      const expanded = open.has(task.key);
      const row = el(document, "tr", { className: `is-task tone-${taskTone(task)}` });
      const name = el(document, "th", { attrs: { scope: "row" } });
      const head = el(document, "span", { className: "wbs-task-line" });
      head.append(...taskHead(document, task, expanded, { canRemove }));
      name.append(head);
      if (!isActiveTask(task) && lifecycleLabel(task)) head.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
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
export function renderCards(document, tasks, { canRemove = false } = {}) {
  const list = el(document, "div", { className: "wbs-cards" });
  for (const group of storyGroups(tasks)) {
    const section = el(document, "section", { className: "wbs-card-group" });
    section.append(storyHeading(document, group.story, "h3", { canRemove }));
    const items = el(document, "ul", { className: "wbs-card-list" });
    for (const task of group.tasks) {
      const item = el(document, "li", { className: canRemove ? "wbs-card-item has-remove" : "wbs-card-item" });
      const card = el(document, "button", { className: `wbs-card tone-${taskTone(task)}`, attrs: { type: "button", "data-action": "task", "data-key": task.key } });
      const top = el(document, "span", { className: "wbs-card-top" });
      top.append(el(document, "span", { className: "wbs-name", text: taskTitle(task) }));
      const cardRefs = taskRefs(document, task, { links: false });
      if (cardRefs) top.append(cardRefs);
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
      // beside the card, not in it: a button holds no button
      if (canRemove) item.append(removeButton(document, `Delete record of ${taskTitle(task)}`, { "data-key": task.key }));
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
// Its title opens the Task's plan; "Plan" opens every Step's details here.
export function renderTaskSteps(document, task, { back = "Tasks", plan = false } = {}) {
  const box = el(document, "div", { className: "wbs-task" });
  if (back) box.append(backButton(document, back));
  const head = el(document, "div", { className: "wbs-task-head" });
  const title = el(document, "h3", { className: "wbs-task-title" });
  title.append(el(document, "button", { className: "wbs-plan-open", text: taskTitle(task), attrs: { type: "button", "data-action": "plan", "data-key": task.key } }));
  head.append(title);
  const meta = el(document, "p", { className: "wbs-task-meta" });
  meta.append(el(document, "span", { className: "wbs-count", text: `${taskProgress(task).text} steps done` }));
  if (lifecycleLabel(task)) meta.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
  appendTaskLinks(document, meta, task);
  head.append(meta, stageBar(document, task));
  const intent = textOf(task.intent);
  if (intent) head.append(el(document, "p", { className: "wbs-intent", text: intent }));
  box.append(head);
  const planToggle = el(document, "button", {
    className: "text-button wbs-plan-toggle",
    attrs: { type: "button", "data-action": "steps-plan", "data-key": task.key, "aria-expanded": String(plan) },
  });
  planToggle.append(el(document, "span", { text: plan ? "▾" : "▸", attrs: { "aria-hidden": "true" } }), el(document, "span", { text: "Plan" }));
  box.append(planToggle);
  if (plan) box.append(renderPlanSteps(document, task));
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
  box.append(panelTop(document, back, close));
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

function panelTop(document, back, close) {
  const top = el(document, "div", { className: "wbs-step-top" });
  if (back) top.append(backButton(document, back));
  if (close) top.append(el(document, "button", { className: "text-button wbs-close", text: "Close", attrs: { type: "button", "data-action": "close" } }));
  return top;
}

function textOf(value) {
  return typeof value === "string" ? value.trim() : "";
}

function countOf(value) {
  if (Array.isArray(value)) return value.length;
  return Number.isFinite(value) ? value : 0;
}

// A Story's plan: each of its Tasks with what it is for and how far it got.
export function renderStoryPlan(document, story, tasks, { back = null, close = false } = {}) {
  const box = el(document, "div", { className: "wbs-step wbs-plan" });
  box.append(panelTop(document, back, close));
  box.append(el(document, "p", { className: "wbs-step-task", text: "Story plan" }));
  box.append(el(document, "h3", { className: "wbs-step-title", text: story ?? NO_STORY }));
  const done = tasks.filter((task) => { const { done: d, total } = taskProgress(task); return total > 0 && d === total; }).length;
  box.append(el(document, "p", { className: "wbs-step-state", text: `${done}/${tasks.length} tasks done` }));
  const list = el(document, "ul", { className: "wbs-plan-list" });
  for (const task of tasks) {
    const item = el(document, "li");
    const button = el(document, "button", { className: `wbs-plan-item tone-${taskTone(task)}`, attrs: { type: "button", "data-action": "plan", "data-key": task.key } });
    const top = el(document, "span", { className: "wbs-plan-item-top" });
    top.append(el(document, "span", { className: "wbs-name", text: taskTitle(task) }),
      el(document, "span", { className: "wbs-count", text: taskProgress(task).text }));
    const itemRefs = taskRefs(document, task, { links: false });
    if (itemRefs) top.append(itemRefs);
    if (lifecycleLabel(task)) top.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
    button.append(top);
    const intent = textOf(task.intent);
    if (intent) button.append(el(document, "span", { className: "wbs-intent", text: intent }));
    if (taskAttention(task).length) button.append(attentionBadges(document, task));
    item.append(button);
    list.append(item);
  }
  box.append(list);
  return box;
}

// Every Step of a Task in order, with what it does and when it counts as done.
export function renderPlanSteps(document, task) {
  const list = el(document, "ol", { className: "wbs-plan-steps" });
  for (const step of taskSteps(task)) {
    const item = el(document, "li", { className: `wbs-plan-step tone-${stepTone(step)}` });
    const open = el(document, "button", { className: "wbs-plan-step-open", attrs: { type: "button", "data-action": "step", "data-key": task.key, "data-step": step.id } });
    open.append(stepMark(document, step), el(document, "span", { className: "wbs-plan-step-id", text: step.id }),
      el(document, "span", { className: "wbs-name", text: step.title ?? step.id }),
      el(document, "span", { className: "wbs-count", text: stepStateLabel(step) }));
    item.append(open);
    const detail = textOf(step.detail);
    if (detail) item.append(el(document, "p", { className: "wbs-text", text: detail }));
    const verify = textOf(step.verify);
    if (verify) item.append(el(document, "p", { className: "wbs-text wbs-verify", text: `Done when: ${verify}` }));
    const facts = [];
    if (Array.isArray(step.depends_on) && step.depends_on.length) facts.push(`After ${step.depends_on.join(", ")}`);
    if (textOf(step.agent)) facts.push(`Agent ${textOf(step.agent)}`);
    if (facts.length) item.append(el(document, "p", { className: "wbs-muted wbs-plan-facts", text: facts.join(" · ") }));
    list.append(item);
  }
  return list;
}

// A Task's plan: its issue, what it is for, its revisions, and every Step.
export function renderTaskPlan(document, task, { back = null, close = false } = {}) {
  const box = el(document, "div", { className: "wbs-step wbs-plan" });
  box.append(panelTop(document, back, close));
  box.append(el(document, "p", { className: "wbs-step-task", text: task.story ? `Task plan · ${task.story}` : "Task plan" }));
  box.append(el(document, "h3", { className: "wbs-step-title", text: taskTitle(task) }));
  const meta = el(document, "p", { className: "wbs-step-state" });
  meta.append(el(document, "span", { className: "wbs-count", text: `${taskProgress(task).text} steps done` }));
  if (lifecycleLabel(task)) meta.append(el(document, "span", { className: "ui-badge", text: lifecycleLabel(task) }));
  appendTaskLinks(document, meta, task);
  box.append(meta);
  const section = (heading, body) => {
    const part = el(document, "section", { className: "wbs-section" });
    part.append(el(document, "h4", { text: heading }));
    part.append(typeof body === "string" ? el(document, "p", { className: "wbs-text", text: body }) : body);
    box.append(part);
  };
  section("Intent", textOf(task.intent) || "No intent recorded.");
  const revision = Number.isFinite(task.revision) ? `Revision ${task.revision}` : "";
  const pending = countOf(task.pending_revisions);
  const revisions = [revision, pending ? `${pending} pending revision${pending === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
  if (revisions) section("Revisions", revisions);
  section("Steps", renderPlanSteps(document, task));
  return box;
}

// --- the view ---------------------------------------------------------------
// `fetchJson(path)` answers the payload or throws an error with `code` and
// `details` (api-client.js). `compact()` says whether the screen is a
// phone's. `onAvailability({ available, reason })` hears whether the pane
// has a WBS to show.
export function createWbsView({ paneId, document = globalThis.document, fetchJson, compact = () => false,
  onAvailability = () => {}, now = () => Date.now(), refreshMs = WBS_REFRESH_MS, postJson = null,
  confirm = (text) => globalThis.confirm(text),
  timers = { setInterval: (...args) => globalThis.setInterval(...args), clearInterval: (id) => globalThis.clearInterval(id) } }) {
  const root = el(document, "div", { className: "wbs-pane", attrs: { "data-pane-id": paneId } });
  root.hidden = true;
  const toolbar = el(document, "div", { className: "wbs-toolbar" });
  const heading = el(document, "h2", { className: "wbs-heading", text: "WBS" });
  const status = el(document, "p", { className: "wbs-status", attrs: { role: "status" } });
  toolbar.append(heading, status);
  const body = el(document, "div", { className: "wbs-body", attrs: { tabindex: "-1" } });
  const detail = el(document, "aside", { className: "wbs-side", attrs: { "aria-label": "Step" } });
  detail.hidden = true;
  const main = el(document, "div", { className: "wbs-main" });
  main.append(body, detail);
  root.append(toolbar, main);

  let tasks = null;
  // whether plan-status has `remove` (the server says); the delete buttons show only then
  let canRemove = false;
  // what the last delete did when something was not deleted, shown in the status line for a while
  let notice = null;
  let noticeAt = 0;
  let removing = false;
  let loaded = "";
  // not_wbs answers in a row since the last list: herdr now and then cannot
  // tell what a pane runs, so a WBS already on screen stays for a few.
  let notWbsInRow = 0;
  let error = null;
  let visible = false;
  let timer = null;
  let pending = null;
  let drawnAt = 0;
  // What is open, newest last: a Story's plan, a Task's plan, a Task's Steps
  // (a phone's), one Step. A phone shows the last of `screens` (none: the
  // cards); a desktop shows the last of `side` beside the table.
  let screens = [];
  let side = [];
  // a phone's Steps screen with the Task's plan opened over its Steps
  let stepsPlan = false;
  // The open Tasks of the table: the user's choice, else folded.
  const toggled = new Map();

  const findTask = (key) => tasks?.find((task) => task?.key === key) ?? null;
  const findStep = (task, id) => taskSteps(task).find((step) => step.id === id) ?? null;
  const findStory = (name) => storyGroups(tasks ?? []).find((group) => (group.story ?? "") === name) ?? null;

  function openKeys() {
    return new Set((tasks ?? []).filter((task) => toggled.get(task.key) ?? false).map((task) => task.key));
  }

  // An entry with what it points at, or null once the record lost it.
  function resolve(entry) {
    if (entry.kind === "story") {
      const group = findStory(entry.story);
      return group && { entry, group };
    }
    const task = findTask(entry.key);
    if (!task) return null;
    if (entry.kind !== "step") return { entry, task };
    const step = findStep(task, entry.step);
    return step && { entry, task, step };
  }

  // The entries up to the first one the record lost.
  function live(entries) {
    const kept = [];
    for (const entry of entries) {
      const found = resolve(entry);
      if (!found) break;
      kept.push(found);
    }
    return kept;
  }

  const BACK_TEXT = { story: "Story", plan: "Plan", task: "Steps", step: "Step" };
  const backText = (shown) => shown.length > 1 ? BACK_TEXT[shown.at(-2).entry.kind] : null;
  const SIDE_LABEL = { story: "Story plan", plan: "Task plan", step: "Step" };

  function renderEntry({ entry, group, task, step }, back, close, time) {
    if (entry.kind === "story") return renderStoryPlan(document, group.story, group.tasks, { back, close });
    if (entry.kind === "plan") return renderTaskPlan(document, task, { back, close });
    if (entry.kind === "task") return renderTaskSteps(document, task, { back: back ?? "Tasks", plan: stepsPlan });
    return renderStepDetail(document, task, step, { now: time, back, close });
  }

  // The element that had the focus, found again after a redraw by what it does.
  function focusKey() {
    const active = document.activeElement;
    if (!active || !root.contains?.(active) || !active.dataset?.action) return null;
    return [active.dataset.action, active.dataset.key ?? "", active.dataset.step ?? "", active.dataset.story ?? ""];
  }

  function refocus(key) {
    if (!key) return;
    const [action, task, step, story] = key;
    const match = [...root.querySelectorAll("[data-action]")].find((node) => node.dataset.action === action &&
      (node.dataset.key ?? "") === task && (node.dataset.step ?? "") === step &&
      (node.dataset.story ?? "") === story);
    match?.focus({ preventScroll: true });
  }

  function draw() {
    drawnAt = now();
    const phone = compact();
    root.setAttribute("data-layout", phone ? "compact" : "wide");
    if (notice && now() - noticeAt > NOTICE_MS) notice = null;
    status.textContent = error ? error : notice ? notice : tasks ? `Updated ${clockText(new Date(drawnAt).toISOString(), drawnAt)}` : "Loading WBS…";
    status.setAttribute("data-error", String(Boolean(error || notice)));
    if (tasks === null) return;
    const keep = focusKey();
    const scroll = body.scrollTop;
    const time = now();
    let content;
    let panel = null;
    if (!tasks.length) {
      content = el(document, "p", { className: "wbs-empty", text: "No plans recorded yet." });
    } else if (phone) {
      const shown = live(screens);
      screens = shown.map(({ entry }) => entry);
      content = shown.length ? renderEntry(shown.at(-1), backText(shown) ?? "Tasks", false, time) : renderCards(document, tasks, { canRemove });
    } else {
      const shown = live(side);
      side = shown.map(({ entry }) => entry);
      const top = side.at(-1);
      const selected = top?.kind === "step" ? top : null;
      content = renderTable(document, tasks, { open: openKeys(), selected, canRemove });
      if (shown.length) {
        panel = renderEntry(shown.at(-1), backText(shown), true, time);
        detail.setAttribute("aria-label", SIDE_LABEL[top.kind]);
      }
    }
    body.replaceChildren(content);
    detail.hidden = panel === null;
    detail.replaceChildren(...(panel ? [panel] : []));
    body.scrollTop = scroll;
    refocus(keep);
  }

  // A phone moved to another screen: from its top, with the focus on it.
  function moved() {
    draw();
    body.scrollTop = 0;
    body.focus?.({ preventScroll: true });
  }

  // A desktop opened something: from the panel, on top of what it shows;
  // from the table, in its place (pressed again, it closes).
  function openBeside(entry, fromPanel) {
    const same = (other) => other && other.kind === entry.kind && other.key === entry.key && other.step === entry.step && other.story === entry.story;
    if (fromPanel) side = [...side, entry];
    else side = side.length === 1 && same(side[0]) ? [] : [entry];
    draw();
    if (fromPanel) detail.scrollTop = 0;
  }

  function open(entry, target) {
    if (compact()) {
      if (entry.kind === "task") stepsPlan = false;
      screens = [...screens, entry];
      moved();
    } else {
      openBeside(entry, Boolean(detail.contains?.(target)));
    }
  }

  root.addEventListener("click", (event) => {
    const target = event.target?.closest?.("[data-action]");
    if (!target || !root.contains?.(target)) return;
    const { action, key, step, story } = target.dataset;
    if (action === "toggle") { toggled.set(key, !openKeys().has(key)); draw(); }
    else if (action === "steps-plan") { stepsPlan = !stepsPlan; draw(); }
    else if (action === "story") open({ kind: "story", story: story ?? "" }, target);
    else if (action === "plan") open({ kind: "plan", key }, target);
    else if (action === "task") open({ kind: "task", key }, target);
    else if (action === "step") open({ kind: "step", key, step }, target);
    else if (action === "remove") removeClicked(key, story);
    else if (action === "close") { side = []; draw(); }
    else if (action === "back" && compact()) { screens = screens.slice(0, -1); moved(); }
    else if (action === "back") { side = side.slice(0, -1); draw(); }
  });

  // A delete button pressed: a Task's (`key`) or a Story's (`story`).
  function removeClicked(key, story) {
    if (key !== undefined) {
      const task = findTask(key);
      if (task) void removeRecords(taskTitle(task), [task], { story: false });
      return;
    }
    const group = findStory(story ?? "");
    if (group) void removeRecords(group.story ?? NO_STORY, group.tasks, { story: true });
  }

  // Deletes the records of `list` (a Task alone, or a Story's Tasks) after a
  // confirmation. Tasks in progress (the record's own `lifecycle`, as the
  // script judges it) are asked about once more, and only that answer sends force.
  async function removeRecords(name, list, { story }) {
    if (removing || !canRemove || typeof postJson !== "function" || !list.length) return;
    const running = list.filter((task) => task.lifecycle === IN_PROGRESS).length;
    const question = story
      ? `Delete the records of ${list.length} Task${list.length === 1 ? "" : "s"} in Story ${name}?`
      : `Delete the record of ${name}?`;
    if (!confirm(question)) return;
    if (running && !confirm(`Includes ${running} Task${running === 1 ? "" : "s"} in progress. Delete ${running === 1 ? "it" : "them"} anyway?`)) return;
    removing = true;
    try {
      const answer = await postJson(`/api/panes/${encodeURIComponent(paneId)}/wbs/remove`, { keys: list.map((task) => task.key), force: running > 0 });
      const refused = Array.isArray(answer?.refused) ? answer.refused : [];
      notice = refused.length ? `Not deleted: ${refused.map((item) => `${item?.key} (${REFUSED_TEXT[item?.reason] ?? "refused"})`).join(", ")}` : null;
    } catch (failure) {
      notice = failure?.details?.reason === "wbs_no_remove" ? "This wbs cannot delete records yet." : "Couldn't delete. Try again.";
    } finally {
      removing = false;
    }
    noticeAt = now();
    // a poll that started before the deletion would still show the old list
    if (pending) await pending;
    await refresh();
    if (visible) draw();
  }

  async function load() {
    try {
      const payload = await fetchJson(`/api/panes/${encodeURIComponent(paneId)}/wbs`);
      const next = Array.isArray(payload?.tasks) ? payload.tasks.filter((task) => task && typeof task === "object") : [];
      const nextCanRemove = payload?.canRemove === true;
      // the same text for the same answer, so a poll that learns nothing draws nothing
      const text = `${nextCanRemove}${JSON.stringify(next)}`;
      const changed = text !== loaded || error !== null;
      tasks = next;
      canRemove = nextCanRemove;
      loaded = text;
      error = null;
      notWbsInRow = 0;
      onAvailability({ available: true });
      if (visible && (changed || now() - drawnAt >= REDRAW_MS)) draw();
    } catch (failure) {
      const reason = failure?.details?.reason ?? (failure?.code === "wbs_unavailable" ? "not_wbs" : null);
      if (reason === "not_wbs" && tasks !== null && ++notWbsInRow <= WBS_NOT_WBS_TOLERATED) return;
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
