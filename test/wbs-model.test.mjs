import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  blockerText, clockText, currentStep, flagLabel, flagTone, formatMinutes, isActiveTask, lifecycleLabel,
  stepMinutes, stepStateLabel, stepSymbol, stepTone, storyGroups, taskAttention, taskIssueNumber, taskLink, taskPullRequest,
  taskProgress, taskTitle, taskTone,
} from "../public/wbs/wbs-model.js";

const LIST = JSON.parse(await readFile(new URL("./fixtures/wbs-list.json", import.meta.url), "utf8"));

test("plan-status's lifecycle words read as in progress, finished and stopped", () => {
  assert.equal(isActiveTask({ lifecycle: "진행" }), true);
  assert.equal(isActiveTask({ lifecycle: "종료" }), false);
  assert.equal(lifecycleLabel({ lifecycle: "진행" }), "In progress");
  assert.equal(lifecycleLabel({ lifecycle: "종료" }), "Finished");
  assert.equal(lifecycleLabel({ lifecycle: "중단" }), "Stopped");
  assert.equal(lifecycleLabel({}), "");
  assert.deepEqual(LIST.map(isActiveTask), [false, true, true, true, true, true, true, true, true]);
});

test("a task reads as its title, progress, current step and what needs a look", () => {
  const task = LIST[5];
  assert.equal(taskTitle(task), "Task 6: 라우트 구현 <b>6</b>");
  assert.equal(taskTitle({ key: "repo/x" }), "repo/x");
  assert.equal(taskTitle({}), "Untitled task");
  assert.deepEqual(taskProgress(task), { done: 5, total: 8, text: "5/8" });
  assert.equal(currentStep(task).state, "IN_PROGRESS");
  assert.equal(currentStep(LIST[0]), null, "every step done");
  assert.equal(currentStep({ steps: [{ id: "a", state: "DONE" }, { id: "b", state: "PENDING" }] }).id, "b");
  assert.equal(taskLink(task), "https://example.com/issues/6");
  assert.equal(taskLink({ task: { issue_url: "javascript:alert(1)" } }), null);
  assert.equal(taskLink({ task: { issue_url: "not a url" } }), null);

  // the issue's number: from /issues/N only
  assert.equal(taskIssueNumber(task), 6);
  assert.equal(taskIssueNumber({ task: { issue_url: "https://github.com/o/r/issues/12/" } }), 12);
  assert.equal(taskIssueNumber({ task: { issue_url: "https://github.com/o/r/pull/12" } }), null, "a pull request link is not an issue");
  assert.equal(taskIssueNumber({ task: { issue_url: "javascript:alert(1)//issues/3" } }), null);
  assert.equal(taskIssueNumber({}), null);

  // the pull request: from plan-status's pull_request; older output has none
  assert.deepEqual(taskPullRequest({ pull_request: { number: 7, state: "MERGED", url: "https://github.com/o/r/pull/7" } }),
    { number: 7, state: "MERGED", label: "Merged", tone: "done", url: "https://github.com/o/r/pull/7" });
  assert.equal(taskPullRequest({ pull_request: { number: 8, state: "OPEN", url: null } }).url, null);
  assert.equal(taskPullRequest({ pull_request: { number: 8, state: "OPEN", url: "javascript:alert(1)" } }).url, null);
  assert.equal(taskPullRequest({ pull_request: { number: 9, state: "CLOSED" } }).tone, "stop");
  assert.deepEqual([taskPullRequest({ pull_request: { number: 9, state: "DRAFT" } }).label, taskPullRequest({ pull_request: { number: 9, state: "DRAFT" } }).tone], ["", "unknown"], "an unknown state has no label and its own tone");
  for (const none of [{}, { pull_request: null }, { pull_request: "7" }, { pull_request: { number: "7" } }, { pull_request: { number: 0 } }, null]) {
    assert.equal(taskPullRequest(none), null);
  }

  // attention is plan-status's own list, labelled
  const flagged = LIST.find((item) => item.attention.length === 2);
  const attention = taskAttention(flagged);
  assert.deepEqual(attention.map((item) => [item.step, item.flag, item.label, item.tone]), [
    [flagged.attention[0].step, "stalled", "Stalled", "warning"],
    [flagged.attention[1].step, "long", "Long-running", "warning"],
  ]);
  assert.equal(attention[0].stepTitle, flagged.steps.find((step) => step.id === flagged.attention[0].step).title);
  assert.equal(taskTone(flagged), "warning");
  assert.equal(taskTone({ attention: [{ step: "a", flag: "needs-decision" }], steps: [] }), "danger");
  assert.equal(taskTone(LIST[0]), "done");
  assert.equal(taskTone({ lifecycle: "진행", attention: [] }), "run");
  assert.equal(flagLabel("needs-decision"), "Needs decision");
  assert.equal(flagTone("failed"), "danger");
  assert.equal(flagTone("long"), "warning");
});

test("steps read as a symbol, a state, a tone and how long they took", () => {
  assert.deepEqual(["DONE", "IN_PROGRESS", "BLOCKED", "FAILED", "PENDING"].map((state) => [stepTone({ state }), stepSymbol({ state }), stepStateLabel({ state })]), [
    ["done", "✓", "Done"], ["run", "▶", "In progress"], ["stop", "■", "Blocked"], ["stop", "✕", "Failed"], ["pending", "○", "Not started"],
  ]);
  assert.equal(stepMinutes({ took_minutes: 55 }), 55);
  assert.equal(stepMinutes({ took_minutes: null, elapsed_minutes: 12 }), 12);
  assert.equal(stepMinutes({}), null);
  assert.deepEqual([0, 45, 60, 125, 1440, 1530].map(formatMinutes), ["0m", "45m", "1h", "2h 5m", "1d", "1d 1h"]);
  assert.equal(formatMinutes(null), "");
  assert.deepEqual(blockerText({ type: "decision", reason: "A or B" }), { kind: "Needs a decision", reason: "A or B" });
  assert.equal(blockerText(null), null);
  assert.equal(clockText(new Date(2026, 11, 14, 9, 5).toISOString(), new Date(2026, 11, 14, 18).getTime()), "09:05");
  assert.equal(clockText(new Date(2026, 11, 13, 9, 5).toISOString(), new Date(2026, 11, 14, 18).getTime()), "12-13 09:05");
});

test("tasks group by story in list order, the storyless apart", () => {
  const groups = storyGroups([...LIST, { key: "solo" }, null]);
  assert.deepEqual(groups.map((group) => [group.story, group.tasks.length]), [
    [null, 2], ["Story A: 데이터 API 전환", 7], ["Story B: 수집 성능 측정", 1],
  ]);
});
