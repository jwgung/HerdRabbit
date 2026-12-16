import { readFile } from "node:fs/promises";
import { join } from "node:path";

// The agent the snapshot names for the pane, lower case, or null.
export function paneAgentName(pane) {
  const reported = pane?.agent_session && typeof pane.agent_session === "object" ? pane.agent_session : null;
  const name = [pane?.agent, reported?.agent].find((value) => typeof value === "string" && value.trim());
  return name ? name.trim().toLowerCase() : null;
}

// Where this machine's processes are read: herdr's process info is about this
// machine's panes only (a connected PC's pane answers null, src/multi-server-client.mjs).
const PROC_ROOT = process.platform === "linux" ? "/proc" : null;
// How many looks in a row that cannot tell a pane's program keep the last sure
// answer before it is given up (src/pane-attach.mjs, src/wbs.mjs).
export const MAX_UNSURE_LOOKS = 3;

// A process herdr answered without its argv (herdr leaves it out now and then
// while the process runs on), with the argv this machine's /proc gives for the
// same pid: only when the process there still has herdr's name (its comm) and
// is in herdr's foreground group, so another process on that pid, or a pid
// from another pid namespace, is never read as it. Else the process as it was.
async function withArgv(processInfo, group, procRoot) {
  if (!procRoot || hasArgv(processInfo) || !Number.isSafeInteger(processInfo?.pid) || processInfo.pid <= 0) return processInfo;
  const dir = join(procRoot, String(processInfo.pid));
  try {
    const [cmdline, comm, stat] = await Promise.all([
      readFile(join(dir, "cmdline"), "utf8"), readFile(join(dir, "comm"), "utf8"), readFile(join(dir, "stat"), "utf8"),
    ]);
    const name = comm.replace(/\n$/u, "");
    if (typeof processInfo.name === "string" && processInfo.name !== name) return processInfo;
    // stat: "pid (comm) state ppid pgrp …"; comm may hold spaces and parentheses
    const pgrp = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
    if (Number.isSafeInteger(group) && pgrp !== group) return processInfo;
    const argv = cmdline.split("\0");
    if (argv.at(-1) === "") argv.pop();
    return argv.length > 0 && argv[0] !== "" ? { ...processInfo, argv } : processInfo;
  } catch {
    return processInfo;
  }
}

export function hasArgv(processInfo) {
  return Array.isArray(processInfo?.argv) && processInfo.argv.length > 0;
}

// The pane's foreground processes by herdr's process info: { processes, group,
// complete }, where `group` is the foreground process group (or the pids,
// when herdr gives none) and `complete` is false when a process is still
// without its argv, so what it runs cannot be told. Null when this herdr
// cannot tell (an older herdr, a connected PC's pane); a failed call rejects.
export async function paneForegroundLook(herdr, paneId, { procRoot = PROC_ROOT } = {}) {
  if (typeof herdr?.paneProcessInfo !== "function") return null;
  const info = await herdr.paneProcessInfo(paneId);
  if (!info || typeof info !== "object") return null;
  const details = info.process_info ?? info;
  const listed = Array.isArray(details?.foreground_processes) ? details.foreground_processes : [];
  const groupId = Number.isSafeInteger(details?.foreground_process_group_id) ? details.foreground_process_group_id : null;
  const processes = await Promise.all(listed.map((item) => withArgv(item, groupId, procRoot)));
  const group = groupId !== null ? `g${groupId}` : processes.map((item) => item?.pid).sort().join(",");
  return { processes, group, complete: processes.every(hasArgv) };
}

// The pane's foreground processes ({ pid, argv, … }) by herdr's process info;
// none when this herdr cannot tell or the call fails.
export async function paneForegroundProcesses(herdr, paneId, options) {
  try {
    return (await paneForegroundLook(herdr, paneId, options))?.processes ?? [];
  } catch {
    return [];
  }
}

// What a pane runs, from a look (paneForegroundLook's answer, or FAILED_LOOK
// when the call failed) and the answer before it ({ value, group, unsure }):
// `judge(processes)` on a look that can tell, which is one with every
// process's argv or one where `found(value)` (a program was found among the
// processes that have it; the ones without are often a short-lived child, such
// as the git a wbs refresh runs). A look that cannot (a failed call, or a
// process without its argv in the same foreground group as before) keeps the
// last answer, up to MAX_UNSURE_LOOKS such looks in a row; then, or when there
// is no answer before or the group changed, what can be told is believed (a
// process without argv counts as running nothing known).
export function settleLook(previous, look, judge, { found = Boolean, maxUnsure = MAX_UNSURE_LOOKS } = {}) {
  const failed = look === FAILED_LOOK;
  if (!failed) {
    const value = judge(look?.processes ?? []);
    if (look === null || look.complete || found(value)) return { value, group: look?.group ?? null, unsure: 0, sure: true };
  }
  const sameGroup = failed || look.group === previous?.group;
  const unsure = (previous?.unsure ?? 0) + 1;
  if (previous && sameGroup && unsure < maxUnsure) return { value: previous.value, group: previous.group, unsure, sure: false };
  if (failed) return { value: judge([]), group: null, unsure: 0, sure: true };
  return { value: judge(look.processes), group: look.group, unsure: 0, sure: true };
}

// What paneForegroundLook's rejection is passed to settleLook as.
export const FAILED_LOOK = Object.freeze({ failed: true });
