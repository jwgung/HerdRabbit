import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AttachedClaudePanes, attachedJobShort } from "../src/pane-attach.mjs";
import { FAILED_LOOK, settleLook } from "../src/pane-agent.mjs";

const SHORT = "c802cce8";
const SESSION = "c802cce8-aba6-4132-b5b6-73e4462a3906";
const VERSIONED = "/mnt/data/dev/local/share/claude/versions/2.1.329";

async function config(state = { state: "blocked", sessionId: SESSION, daemonShort: SHORT, cwd: "/work/repo", forkParentSessionId: "11111111-2222-4333-8444-555555555555" }) {
  const dir = await mkdtemp(join(tmpdir(), "attach-"));
  await mkdir(join(dir, "jobs", SHORT), { recursive: true });
  await writeFile(join(dir, "jobs", SHORT, "state.json"), JSON.stringify(state));
  return dir;
}

function fakeHerdr(table) {
  const calls = [];
  return { calls, async paneProcessInfo(id) { calls.push(id); return { process_info: { foreground_processes: table[id] ?? [] } }; } };
}

const attach = (argv) => [{ pid: 7, name: "x", argv }];
const pane = (id, extra = {}) => ({ pane_id: id, terminal_id: `t-${id}`, agent_status: "unknown", ...extra });

test("an attach client becomes a Claude pane on the job's session", async () => {
  const dir = await config();
  const herdr = fakeHerdr({ "w1:p1": attach([VERSIONED, "attach", SHORT]) });
  const snapshot = { panes: [pane("w1:p1")] };
  await new AttachedClaudePanes({ configDir: dir }).enrich(snapshot, herdr);
  assert.equal(snapshot.panes[0].agent, "claude");
  assert.deepEqual(snapshot.panes[0].agent_session, { agent: "claude", kind: "id", source: "herdrabbit:attach", value: SESSION });
  assert.equal(snapshot.panes[0].agent_status, "blocked");
  await rm(dir, { recursive: true });
});

test("a plain claude executable counts, other programs and shapes do not", () => {
  assert.equal(attachedJobShort({ argv: ["/usr/bin/claude", "attach", SHORT] }), SHORT);
  assert.equal(attachedJobShort({ argv: ["/usr/bin/vim", "attach", SHORT] }), null);
  assert.equal(attachedJobShort({ argv: [VERSIONED, "resume", SHORT] }), null);
  assert.equal(attachedJobShort({ argv: [VERSIONED, "attach", "zzz"] }), null);
  assert.equal(attachedJobShort({ argv: [VERSIONED, "attach"] }), null);
});

test("an unknown job, or a state without this job's session, leaves the pane alone", async () => {
  const dir = await config({ state: "idle", sessionId: "99999999-aba6-4132-b5b6-73e4462a3906" });
  const herdr = fakeHerdr({ "w1:p1": attach([VERSIONED, "attach", SHORT]), "w1:p2": attach([VERSIONED, "attach", "deadbeef"]) });
  const snapshot = { panes: [pane("w1:p1"), pane("w1:p2")] };
  await new AttachedClaudePanes({ configDir: dir }).enrich(snapshot, herdr);
  for (const item of snapshot.panes) assert.equal(item.agent, undefined);
  await rm(dir, { recursive: true });
});

test("a pane herdr already names an agent for is never looked at or changed", async () => {
  const dir = await config();
  const herdr = fakeHerdr({ "w1:p1": attach([VERSIONED, "attach", SHORT]) });
  const own = { pane_id: "w1:p1", agent: "codex", agent_status: "working", agent_session: { agent: "codex", kind: "id", value: "abc" } };
  const viaSession = { pane_id: "w1:p2", agent_session: { agent: "claude", kind: "id", value: "x" } };
  const snapshot = { panes: [own, viaSession] };
  const before = JSON.stringify(snapshot);
  await new AttachedClaudePanes({ configDir: dir }).enrich(snapshot, herdr);
  assert.equal(JSON.stringify(snapshot), before);
  assert.deepEqual(herdr.calls, []);
  await rm(dir, { recursive: true });
});

test("a pane's process is asked once inside the TTL, then again in the background", async () => {
  const dir = await config();
  const herdr = fakeHerdr({ "w1:p1": attach([VERSIONED, "attach", SHORT]), "w1:p2": [] });
  let clock = 0;
  const enricher = new AttachedClaudePanes({ configDir: dir, now: () => clock });
  for (let i = 0; i < 3; i++) await enricher.enrich({ panes: [pane("w1:p1"), pane("w1:p2")] }, herdr);
  assert.equal(herdr.calls.length, 2);
  clock = 60_000;
  const snapshot = { panes: [pane("w1:p1")] };
  await enricher.enrich(snapshot, herdr);
  assert.equal(snapshot.panes[0].agent, "claude", "the stale answer still serves");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(herdr.calls.length, 3);
  await rm(dir, { recursive: true });
});

test("a herdr that cannot tell leaves panes alone", async () => {
  const snapshot = { panes: [pane("w1:p1")] };
  await new AttachedClaudePanes({ configDir: "/nonexistent" }).enrich(snapshot, {});
  assert.equal(snapshot.panes[0].agent, undefined);
});

// The job writes "blocked" when a turn ends on a question and leaves it there
// after the user answers, until the next turn ends.
async function jobWithTranscript(entries, state = "blocked") {
  const dir = await config({ state, sessionId: SESSION, cwd: "/work/repo", updatedAt: "2026-11-22T07:13:49.070Z" });
  await mkdir(join(dir, "projects", "-work-repo"), { recursive: true });
  await writeFile(join(dir, "projects", "-work-repo", `${SESSION}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return dir;
}

async function statusOf(dir) {
  const herdr = fakeHerdr({ "w1:p1": attach([VERSIONED, "attach", SHORT]) });
  const snapshot = { panes: [pane("w1:p1")] };
  await new AttachedClaudePanes({ configDir: dir }).enrich(snapshot, herdr);
  return snapshot.panes[0].agent_status;
}

const prompt = { type: "user", timestamp: "2026-11-22T07:13:49.044Z", message: { role: "user", content: "ㄱㄱ" } };

test("a blocked job whose transcript went on past it is working", async () => {
  const dir = await jobWithTranscript([
    prompt,
    { type: "assistant", timestamp: "2026-11-22T07:13:53.345Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } },
    { type: "user", timestamp: "2026-11-22T07:14:14.708Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
  ]);
  assert.equal(await statusOf(dir), "working");
  await rm(dir, { recursive: true });
});

test("a done job the user has written to since is working", async () => {
  const dir = await jobWithTranscript([{ ...prompt, timestamp: "2026-11-22T07:20:00.000Z" }], "done");
  assert.equal(await statusOf(dir), "working");
  await rm(dir, { recursive: true });
});

test("a job waiting on a tool's permission stays blocked", async () => {
  const dir = await jobWithTranscript([
    { type: "assistant", timestamp: "2026-11-22T07:13:48.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } },
    // a subagent's entries and other records do not count
    { type: "assistant", isSidechain: true, timestamp: "2026-11-22T07:15:00.000Z", message: { role: "assistant", content: [] } },
    { type: "system", timestamp: "2026-11-22T07:15:00.000Z" },
  ]);
  assert.equal(await statusOf(dir), "blocked");
  await rm(dir, { recursive: true });
});

test("a blocked job without a transcript stays blocked", async () => {
  const dir = await config({ state: "blocked", sessionId: SESSION, cwd: "/work/repo", updatedAt: "2026-11-22T07:13:49.070Z" });
  assert.equal(await statusOf(dir), "blocked");
  await rm(dir, { recursive: true });
});

test("the transcript is read again once it grows", async () => {
  const dir = await jobWithTranscript([prompt]);
  const herdr = fakeHerdr({ "w1:p1": attach([VERSIONED, "attach", SHORT]) });
  const enricher = new AttachedClaudePanes({ configDir: dir });
  const look = async () => { const snapshot = { panes: [pane("w1:p1")] }; await enricher.enrich(snapshot, herdr); return snapshot.panes[0].agent_status; };
  assert.equal(await look(), "blocked");
  await appendFile(join(dir, "projects", "-work-repo", `${SESSION}.jsonl`), `${JSON.stringify({ type: "assistant", timestamp: "2026-11-22T07:13:53.345Z", message: { role: "assistant", content: [] } })}\n`);
  assert.equal(await look(), "working");
  await rm(dir, { recursive: true });
});


// herdr now and then answers a running process without its argv (measured:
// about 1 in 15 looks at a pane running wbs or htop).
const blank = (pid, name) => ({ cwd: "/home/me", name, pid });
function scriptedHerdr(answers) {
  let index = 0;
  return { async paneProcessInfo() { const next = answers[Math.min(index++, answers.length - 1)]; if (next instanceof Error) throw next; return next; } };
}
const info = (group, processes) => ({ process_info: { foreground_process_group_id: group, foreground_processes: processes } });
const WBS_ARGV = ["node", "/home/me/.claude/scripts/plan-status.mjs"];

async function marks(herdr, looks, options = {}) {
  let clock = 0;
  const enricher = new AttachedClaudePanes({ configDir: "/nowhere", now: () => clock, procRoot: options.procRoot ?? null });
  const seen = [];
  for (let i = 0; i < looks; i++) {
    clock += 60_000;
    const snapshot = { panes: [pane("w1:p1")] };
    await enricher.enrich(snapshot, herdr);
    await new Promise((resolve) => setTimeout(resolve, 5));
    seen.push({ wbs: snapshot.panes[0].wbs === true, htop: snapshot.panes[0].htop === true });
  }
  return seen;
}

test("a look without the process's argv, or a failed one, keeps the pane's wbs and htop marks", async () => {
  const wbs = scriptedHerdr([
    info(9, [{ pid: 9, name: "MainThread", argv: WBS_ARGV }]),
    info(9, [blank(9, "MainThread")]),
    new Error("herdr timed out"),
    info(9, [{ pid: 9, name: "MainThread", argv: WBS_ARGV }]),
  ]);
  assert.deepEqual((await marks(wbs, 5)).map((mark) => mark.wbs), [true, true, true, true, true]);
  const htop = scriptedHerdr([info(5, [{ pid: 5, argv: ["htop"] }]), info(5, [blank(5, "htop")]), info(5, [{ pid: 5, argv: ["htop"] }])]);
  // a child wbs runs (its git) gone before herdr reads its argv does not make wbs unsure
  const child = scriptedHerdr([info(9, [{ pid: 9, argv: WBS_ARGV }, blank(31, "git")])]);
  assert.deepEqual((await marks(child, 6)).map((mark) => mark.wbs), [true, true, true, true, true, true]);
  assert.deepEqual((await marks(htop, 4)).map((mark) => mark.htop), [true, true, true, true]);
});

test("a pane whose wbs ended loses its mark, and so does one herdr keeps not telling", async () => {
  // wbs quits: the shell is in front, with its argv
  const quit = scriptedHerdr([info(9, [{ pid: 9, argv: WBS_ARGV }]), info(4, [{ pid: 4, argv: ["bash"] }])]);
  // (each enrich answers the look before it: the next look runs behind it)
  assert.deepEqual((await marks(quit, 3)).map((mark) => mark.wbs), [true, true, false]);
  // wbs quits and the next program comes without argv: a new group is not wbs
  const other = scriptedHerdr([info(9, [{ pid: 9, argv: WBS_ARGV }]), info(12, [blank(12, "vim")])]);
  assert.deepEqual((await marks(other, 3)).map((mark) => mark.wbs), [true, true, false]);
  // the same group without argv: kept twice, given up on the third look
  const silent = scriptedHerdr([info(9, [{ pid: 9, argv: WBS_ARGV }]), info(9, [blank(9, "MainThread")])]);
  assert.deepEqual((await marks(silent, 6)).map((mark) => mark.wbs), [true, true, true, true, false, false]);
  // herdr's calls keep failing: the same
  const failing = scriptedHerdr([info(9, [{ pid: 9, argv: WBS_ARGV }]), new Error("no herdr")]);
  assert.deepEqual((await marks(failing, 6)).map((mark) => mark.wbs), [true, true, true, true, false, false]);
});

test("a process herdr gave without argv is read from this machine's /proc when it is the same process", async () => {
  const proc = await mkdtemp(join(tmpdir(), "proc-"));
  const fake = async (pid, { cmdline, comm, pgrp }) => {
    await mkdir(join(proc, String(pid)));
    await writeFile(join(proc, String(pid), "cmdline"), cmdline.join("\0") + "\0");
    await writeFile(join(proc, String(pid), "comm"), comm + "\n");
    await writeFile(join(proc, String(pid), "stat"), `${pid} (${comm}) S 1 ${pgrp} ${pgrp} 0 -1`);
  };
  await fake(9, { cmdline: WBS_ARGV, comm: "MainThread", pgrp: 9 });
  await fake(5, { cmdline: ["htop"], comm: "htop", pgrp: 77 });
  // never a mark from /proc alone: wbs's pid 9 answered blank from the first look
  const herdr = { async paneProcessInfo(id) { return id === "w1:p1" ? info(9, [blank(9, "MainThread")]) : info(5, [blank(5, "htop")]); } };
  const enricher = new AttachedClaudePanes({ configDir: "/nowhere", procRoot: proc });
  const snapshot = { panes: [pane("w1:p1"), pane("w1:p2")] };
  await enricher.enrich(snapshot, herdr);
  assert.equal(snapshot.panes[0].wbs, true, "the same name and group: /proc's argv");
  assert.equal(snapshot.panes[1].htop, undefined, "another group on that pid is not read as it");
  // another name on the pid is not read either
  const renamed = { async paneProcessInfo() { return info(9, [blank(9, "bash")]); } };
  const other = { panes: [pane("w1:p3")] };
  await new AttachedClaudePanes({ configDir: "/nowhere", procRoot: proc }).enrich(other, renamed);
  assert.equal(other.panes[0].wbs, undefined);
  await rm(proc, { recursive: true });
});

test("settleLook keeps the last answer over looks that cannot tell, and gives up on the third", () => {
  const judge = (processes) => processes.some((item) => item.argv?.[0] === "htop");
  const sure = (group, argv) => ({ processes: [{ pid: 1, argv }], group, complete: true });
  const blind = (group) => ({ processes: [{ pid: 1 }], group, complete: false });
  let state = settleLook(null, sure("g1", ["htop"]), judge);
  assert.deepEqual(state, { value: true, group: "g1", unsure: 0, sure: true });
  state = settleLook(state, blind("g1"), judge);
  assert.deepEqual(state, { value: true, group: "g1", unsure: 1, sure: false });
  state = settleLook(state, FAILED_LOOK, judge);
  assert.deepEqual(state, { value: true, group: "g1", unsure: 2, sure: false });
  state = settleLook(state, blind("g1"), judge);
  assert.deepEqual(state, { value: false, group: "g1", unsure: 0, sure: true });
  // another group, or nothing before: what it sees
  assert.equal(settleLook({ value: true, group: "g1", unsure: 0 }, blind("g2"), judge).value, false);
  assert.equal(settleLook(null, FAILED_LOOK, judge).value, false);
  // a herdr that cannot tell at all (null) is a sure "nothing"
  assert.deepEqual(settleLook({ value: true, group: "g1", unsure: 0 }, null, judge), { value: false, group: null, unsure: 0, sure: true });
});
