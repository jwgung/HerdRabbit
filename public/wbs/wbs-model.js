// What the WBS lens draws, worked out from plan-status's `list --json` (one
// entry per Task: its Story, Steps, progress and the flags plan-status set).
// Pure functions only: the view (wbs-view.js) turns these into elements.
// Which Step is stalled, long, blocked or failed is plan-status's own call,
// read from `flags` and `attention`; nothing here judges it again.

// plan-status's lifecycle words (its own, in Korean): in progress, finished,
// stopped (the worktree is gone). Written as escapes: the page's copy is English.
const LIFECYCLE_ACTIVE = "\u{C9C4}\u{D589}";
const LIFECYCLE_DONE = "\u{C885}\u{B8CC}";
const LIFECYCLE_STOPPED = "\u{C911}\u{B2E8}";

export const FLAG_LABELS = Object.freeze({
  "needs-decision": "Needs decision",
  stalled: "Stalled",
  failed: "Failed",
  blocked: "Blocked",
  long: "Long-running",
});
// The flags that stop the work (plan-status's CRITICAL_FLAGS): drawn as danger.
const CRITICAL_FLAGS = new Set(["needs-decision", "failed", "blocked"]);

const array = (value) => (Array.isArray(value) ? value : []);
const text = (value) => (typeof value === "string" ? value : "");
const time = (value) => {
  if (typeof value !== "string" || !value) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
};

export function flagLabel(flag) {
  return FLAG_LABELS[flag] ?? String(flag ?? "");
}

// "danger" for a flag that stops the work, "warning" for the rest.
export function flagTone(flag) {
  return CRITICAL_FLAGS.has(flag) ? "danger" : "warning";
}

export function isActiveTask(task) {
  return task?.lifecycle === LIFECYCLE_ACTIVE;
}

export function lifecycleLabel(task) {
  if (task?.lifecycle === LIFECYCLE_ACTIVE) return "In progress";
  if (task?.lifecycle === LIFECYCLE_DONE) return "Finished";
  if (task?.lifecycle === LIFECYCLE_STOPPED) return "Stopped";
  return "";
}

export function taskTitle(task) {
  return text(task?.task?.title) || text(task?.key) || "Untitled task";
}

// The Task's issue link, when it is a web address.
export function taskLink(task) {
  const raw = text(task?.task?.issue_url);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

// The Task's issue number, from an issue link (/issues/N). A pull request link
// (/pull/N) or any other address has none.
export function taskIssueNumber(task) {
  const link = taskLink(task);
  if (!link) return null;
  const match = /\/issues\/(\d+)\/?$/u.exec(new URL(link).pathname);
  return match ? Number(match[1]) : null;
}

const PR_STATES = { OPEN: "Open", CLOSED: "Closed", MERGED: "Merged" };
const PR_TONES = { OPEN: "run", CLOSED: "stop", MERGED: "done" };

// The Task's pull request (plan-status's `pull_request`: { number, state, url },
// or null; output from before it existed has none): its number, the state's
// label and tone ("done" merged, "run" open, "stop" closed), and its link when
// that is a web address. A state other than those three has no label and the
// tone "unknown" (drawn in the muted colour, as a bare "PR #N").
export function taskPullRequest(task) {
  const pr = task?.pull_request;
  if (!pr || typeof pr !== "object" || !Number.isInteger(pr.number) || pr.number <= 0) return null;
  const state = text(pr.state).toUpperCase();
  let url = null;
  try {
    const parsed = new URL(text(pr.url));
    if (parsed.protocol === "https:" || parsed.protocol === "http:") url = parsed.href;
  } catch { /* no link */ }
  return { number: pr.number, state, label: PR_STATES[state] ?? "", tone: PR_TONES[state] ?? "unknown", url };
}

export function taskSteps(task) {
  return array(task?.steps).filter((step) => step && typeof step === "object");
}

// done, run (in progress), stop (blocked or failed) or pending (not started).
export function stepTone(step) {
  switch (step?.state) {
    case "DONE": return "done";
    case "IN_PROGRESS": return "run";
    case "BLOCKED":
    case "FAILED": return "stop";
    default: return "pending";
  }
}

const STATE_LABELS = { DONE: "Done", IN_PROGRESS: "In progress", BLOCKED: "Blocked", FAILED: "Failed", PENDING: "Not started" };
const STATE_SYMBOLS = { DONE: "✓", IN_PROGRESS: "▶", BLOCKED: "■", FAILED: "✕", PENDING: "○" };

export function stepStateLabel(step) {
  return STATE_LABELS[step?.state] ?? (text(step?.state) || "Not started");
}

export function stepSymbol(step) {
  return STATE_SYMBOLS[step?.state] ?? STATE_SYMBOLS.PENDING;
}

// How long the Step took, or has run so far, in minutes (plan-status's own count).
export function stepMinutes(step) {
  for (const value of [step?.took_minutes, step?.elapsed_minutes]) {
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

// "45m", "2h 5m", "1d 3h".
export function formatMinutes(minutes) {
  if (!Number.isFinite(minutes) || minutes < 0) return "";
  const whole = Math.round(minutes);
  if (whole < 60) return `${whole}m`;
  if (whole < 1440) {
    const rest = whole % 60;
    return rest ? `${Math.floor(whole / 60)}h ${rest}m` : `${whole / 60}h`;
  }
  const hours = Math.floor((whole % 1440) / 60);
  return hours ? `${Math.floor(whole / 1440)}d ${hours}h` : `${Math.floor(whole / 1440)}d`;
}

// The Step being worked on (in progress, blocked or failed), else the next one
// not started, else null (every Step is done).
export function currentStep(task) {
  const steps = taskSteps(task);
  return steps.find((step) => ["IN_PROGRESS", "BLOCKED", "FAILED"].includes(step.state))
    ?? steps.find((step) => step.state !== "DONE")
    ?? null;
}

export function taskProgress(task) {
  const steps = taskSteps(task);
  const done = Number.isFinite(task?.progress?.done) ? task.progress.done : steps.filter((step) => step.state === "DONE").length;
  const total = Number.isFinite(task?.progress?.total) ? task.progress.total : steps.length;
  return { done, total, text: `${done}/${total}` };
}

// What needs a look, as plan-status listed it ({ step, flag }), with the
// Step's title and how it reads.
export function taskAttention(task) {
  const titles = new Map(taskSteps(task).map((step) => [step.id, text(step.title)]));
  return array(task?.attention).filter((item) => item && typeof item.flag === "string").map((item) => ({
    step: text(item.step),
    stepTitle: titles.get(item.step) ?? "",
    flag: item.flag,
    label: flagLabel(item.flag),
    tone: flagTone(item.flag),
  }));
}

// The Task's colour: danger when a flag stops it, warning for any other
// flag, done when finished, else run.
export function taskTone(task) {
  const attention = taskAttention(task);
  if (attention.some((item) => item.tone === "danger")) return "danger";
  if (attention.length) return "warning";
  if (task?.lifecycle === LIFECYCLE_DONE) return "done";
  return "run";
}

// The Tasks by Story, in the order the list has them. Tasks with no Story
// come in a group of their own (story null).
export function storyGroups(tasks) {
  const groups = new Map();
  for (const task of array(tasks)) {
    if (!task || typeof task !== "object") continue;
    const story = text(task.story) || null;
    if (!groups.has(story)) groups.set(story, { story, tasks: [] });
    groups.get(story).tasks.push(task);
  }
  return [...groups.values()];
}

const pad2 = (n) => String(n).padStart(2, "0");

// A clock time for the record ("14:05", or "12-13 14:05" another day).
export function clockText(value, now) {
  const at = time(value);
  if (at === null) return "";
  const date = new Date(at);
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  return date.toDateString() === new Date(now).toDateString() ? clock : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${clock}`;
}

const BLOCKER_TYPES = { decision: "Needs a decision", dependency: "Waiting on another step", external: "Waiting on something outside", error: "Error" };

// Why a Step is blocked: { kind, reason }, or null.
export function blockerText(blocker) {
  if (!blocker || typeof blocker !== "object") return null;
  return { kind: BLOCKER_TYPES[blocker.type] ?? text(blocker.type), reason: text(blocker.reason) };
}
