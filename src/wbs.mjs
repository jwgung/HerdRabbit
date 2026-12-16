// The WBS lens's server side. A pane whose foreground program is `wbs`
// (plan-status's TUI from claude-code-setup: `node <root>/scripts/plan-status.mjs`,
// with no command or `tui`) is a WBS pane, and its plans are read from that
// same script's `list --json`. The JSON is handed on as it is: what counts as
// stalled, long or blocked is plan-status's own judgement (its `flags` and
// `attention`), never worked out again here.
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { InputValidationError } from "./herdr-client.mjs";
import { FAILED_LOOK, paneForegroundLook, settleLook } from "./pane-agent.mjs";

export const WBS_SCRIPT = "plan-status.mjs";
// `node`, `nodejs`, `node22`, `node-22.1`: what the script can run under.
const NODE_PROGRAM = /^node(?:js)?(?:[-.]?\d+(?:\.\d+)*)?$/u;
// plan-status options that take a value, so the value is not read as a command.
const VALUE_OPTIONS = new Set(["--store", "--dir", "--days", "--file", "--worktree"]);
const LIST_TIMEOUT_MS = 10_000;
const MAX_LIST_BYTES = 8 * 1024 * 1024;
const REMOVE_TIMEOUT_MS = 30_000;
const MAX_REMOVE_KEYS = 200;
// A script without `remove` is asked again after this long (it may be updated).
const NO_REMOVE_RECHECK_MS = 60_000;
// `remove` as a line of --help's command list (`  remove [--force] <key>...`), not the word in prose.
const HELP_REMOVE = /^[ \t]+remove \[/mu;
// A Task's key: `<repository>/<worktree name>`, one slash, neither part
// starting with "." (so never ".." either), and not an option ("-").
const TASK_KEY = /^(?![-.])[^/\\\0\r\n]+\/(?![-.])[^/\\\0\r\n]+$/u;
const MAX_KNOWN_PANES = 256;
// A list read this recently is answered as it is; an older one is answered
// at once while the list is read again behind it, until it is this old: then
// a request waits for a new read, as the first one does.
const LIST_FRESH_MS = 2_000;
const LIST_MAX_AGE_MS = 60_000;
const MAX_KNOWN_LISTS = 64;

// The script a setup without a path of its own installs (~/.claude/scripts).
export function defaultWbsScript(home = homedir()) {
  return join(home, ".claude", "scripts", WBS_SCRIPT);
}

// What a foreground process ({ argv }) says when it is `wbs` showing its
// TUI: the script it runs (an absolute path; a relative one stands for the
// default install, as the process's own folder is not known) and the store it
// was pointed at (`--store`, passed on to `list`), else null. Any other
// command of the script (list, step, touch, …) is not a WBS pane.
export function wbsTargetOf(processInfo, { home = homedir() } = {}) {
  const argv = Array.isArray(processInfo?.argv) ? processInfo.argv : [];
  const [program, script, ...rest] = argv;
  if (typeof program !== "string" || typeof script !== "string") return null;
  if (!NODE_PROGRAM.test(basename(program)) || basename(script) !== WBS_SCRIPT) return null;
  const positional = [];
  let store = null;
  for (let index = 0; index < rest.length; index += 1) {
    const word = rest[index];
    if (typeof word !== "string") return null;
    if (word.startsWith("--")) {
      const [name, inline] = word.split(/=(.*)/su);
      const value = inline ?? (VALUE_OPTIONS.has(name) ? rest[++index] : undefined);
      if (name === "--store" && typeof value === "string" && value) store = value;
      continue;
    }
    positional.push(word);
  }
  if (positional.length > 0 && positional[0] !== "tui") return null;
  return { script: isAbsolute(script) ? script : defaultWbsScript(home), store };
}

// Why a pane has no WBS to show: `not_wbs` (its program is not wbs, or its
// machine cannot say), `wbs_missing` (the script is not a plan-status.mjs
// file), `wbs_failed` (the script ran but gave no list), `wbs_no_remove` (the
// script has no `remove` command yet).
export class WbsUnavailable extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "WbsUnavailable";
    this.reason = reason;
  }
}

const MESSAGES = {
  not_wbs: "This pane is not running wbs.",
  wbs_missing: "The wbs script was not found on this machine.",
  wbs_failed: "wbs could not list its plans.",
  wbs_no_remove: "This wbs cannot delete records yet.",
};

const unavailable = (reason) => new WbsUnavailable(reason, MESSAGES[reason]);

function runFile(file, args, options) {
  return new Promise((resolve, reject) => {
    // a failed run keeps what it printed (`remove` exits 1 with its answer when it refused a key)
    execFile(file, args, options, (error, stdout) => (error ? reject(Object.assign(error, { stdout })) : resolve(stdout)));
  });
}

// Reads a pane's plans: { tasks, canRemove } (`list --json`'s output, and
// whether the script has `remove`), and deletes records through that command.
// `run(file, args, options)` resolves the program's stdout (execFile, no shell).
export class WbsService {
  #reading = new Map();
  #removeSupport = new Map();
  #targets = new Map();
  #lists = new Map();
  // Raised by remove(): a read that began before it must not store its list.
  #generation = 0;

  constructor({ herdr, home = homedir(), nodePath = process.execPath, run = runFile,
    timeoutMs = LIST_TIMEOUT_MS, maxBytes = MAX_LIST_BYTES, removeTimeoutMs = REMOVE_TIMEOUT_MS,
    procRoot, now = () => Date.now(), freshMs = LIST_FRESH_MS, maxAgeMs = LIST_MAX_AGE_MS } = {}) {
    this.now = now;
    this.freshMs = freshMs;
    this.maxAgeMs = maxAgeMs;
    this.procRoot = procRoot;
    this.herdr = herdr;
    this.home = home;
    this.nodePath = nodePath;
    this.run = run;
    this.timeoutMs = timeoutMs;
    this.maxBytes = maxBytes;
    this.removeTimeoutMs = removeTimeoutMs;
  }

  // The wbs the pane runs now ({ script, store }), or null. A look that cannot
  // tell (herdr's call failed, or it left out a process's argv) keeps the wbs
  // the pane was last seen running, as the snapshot's mark does (settleLook).
  async target(paneId) {
    const look = await paneForegroundLook(this.herdr, paneId, { procRoot: this.procRoot })
      .catch(() => FAILED_LOOK);
    const settled = settleLook(this.#targets.get(paneId) ?? null, look, (processes) => {
      for (const processInfo of processes) {
        const target = wbsTargetOf(processInfo, { home: this.home });
        if (target) return target;
      }
      return null;
    });
    if (this.#targets.size >= MAX_KNOWN_PANES && !this.#targets.has(paneId)) this.#targets.clear();
    this.#targets.set(paneId, settled);
    return settled.value;
  }

  async list(paneId) {
    const target = await this.target(paneId);
    if (!target) throw unavailable("not_wbs");
    const script = await this.#script(target.script);
    const args = [script, "list", "--json", ...(target.store ? ["--store", target.store] : [])];
    const key = JSON.stringify(args);
    // plan-status's list takes seconds: the last one read for this script and
    // store is answered while a new one is read behind it, up to maxAgeMs old.
    const known = this.#lists.get(key);
    const age = known ? this.now() - known.at : Infinity;
    let tasks;
    if (age < this.maxAgeMs) {
      if (age >= this.freshMs) this.#reread(key, args).catch(() => {});
      tasks = Promise.resolve(known.tasks);
    } else {
      tasks = this.#reread(key, args);
    }
    const [list, canRemove] = await Promise.all([tasks, this.#supportsRemove(script)]);
    return { tasks: list, canRemove };
  }

  // Reads the list again, the one run several pages (or a page and the read
  // behind it) share, and keeps what it printed.
  #reread(key, args) {
    let reading = this.#reading.get(key);
    if (!reading) {
      const generation = this.#generation;
      reading = this.#read(args)
        .then((tasks) => {
          if (generation === this.#generation) {
            if (this.#lists.size >= MAX_KNOWN_LISTS && !this.#lists.has(key)) this.#lists.clear();
            this.#lists.set(key, { tasks, at: this.now() });
          }
          return tasks;
        })
        .finally(() => { if (this.#reading.get(key) === reading) this.#reading.delete(key); });
      this.#reading.set(key, reading);
    }
    return reading;
  }

  // Whether the script lists `remove` in its --help, asked once per script
  // (a yes is kept; a no is asked again after a while).
  async #supportsRemove(script) {
    const known = this.#removeSupport.get(script);
    if (known && (known.supported || this.now() - known.at < NO_REMOVE_RECHECK_MS)) return known.supported;
    let supported = false;
    try {
      supported = HELP_REMOVE.test(String(await this.#exec([script, "--help"], this.timeoutMs)));
    } catch (error) {
      supported = HELP_REMOVE.test(String(error?.stdout ?? ""));
    }
    this.#removeSupport.set(script, { supported, at: this.now() });
    return supported;
  }

  // Deletes Tasks' records: { removed: [{ key, lifecycle }], refused: [{ key, reason }] }.
  // `keys` are Tasks' `key`s from the list; a Task in progress is refused
  // unless `force`. A key the list does not have is refused as not_found
  // without asking the script.
  async remove(paneId, keys, { force = false } = {}) {
    const target = await this.target(paneId);
    if (!target) throw unavailable("not_wbs");
    const script = await this.#script(target.script);
    if (!(await this.#supportsRemove(script))) throw unavailable("wbs_no_remove");
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_REMOVE_KEYS) {
      throw new InputValidationError(`keys must be 1 to ${MAX_REMOVE_KEYS} Task keys`);
    }
    if (!keys.every((key) => typeof key === "string" && TASK_KEY.test(key))) throw new InputValidationError("Invalid Task key");
    if (typeof force !== "boolean") throw new InputValidationError("force must be true or false");
    const wanted = [...new Set(keys)];
    const listArgs = [script, "list", "--json", ...(target.store ? ["--store", target.store] : [])];
    const known = new Set((await this.#read(listArgs)).map((task) => task?.key));
    const refused = wanted.filter((key) => !known.has(key)).map((key) => ({ key, reason: "not_found" }));
    const asked = wanted.filter((key) => known.has(key));
    let removed = [];
    if (asked.length) {
      // the keys cannot start with "-", so they are never read as options
      const args = [script, "remove", "--json", ...(force ? ["--force"] : []), ...(target.store ? ["--store", target.store] : []), ...asked];
      try {
        const answer = await this.#readRemoval(args);
        removed = answer.removed;
        refused.push(...answer.refused);
      } finally {
        // what a poll shares from before the deletion is stale now, also when
        // the script deleted some records and then gave no answer
        this.#forgetLists();
      }
    }
    return { removed, refused };
  }

  #forgetLists() {
    this.#reading.clear();
    this.#lists.clear();
    this.#generation++;
  }

  // `remove --json`'s answer. The script exits 1 when it refused a key, with
  // the same JSON, so that is read from a failed run too.
  async #readRemoval(args) {
    let stdout;
    try {
      stdout = await this.#exec(args, this.removeTimeoutMs);
    } catch (error) {
      stdout = error?.stdout;
    }
    let answer;
    try {
      answer = JSON.parse(String(stdout));
    } catch {
      throw unavailable("wbs_failed");
    }
    const removed = answer?.removed;
    const refused = answer?.refused;
    const okKey = (item) => item && typeof item === "object" && typeof item.key === "string";
    if (!Array.isArray(removed) || !Array.isArray(refused) || !removed.every(okKey) || !refused.every(okKey)) throw unavailable("wbs_failed");
    return {
      removed: removed.map((item) => ({ key: item.key, lifecycle: typeof item.lifecycle === "string" ? item.lifecycle : "" })),
      refused: refused.map((item) => ({ key: item.key, reason: typeof item.reason === "string" ? item.reason : "not_found" })),
    };
  }

  // The script's real path, when it is a file named plan-status.mjs (a link
  // to some other program is not run).
  async #script(path) {
    try {
      const real = await realpath(path);
      if (basename(real) !== WBS_SCRIPT || !(await stat(real)).isFile()) throw new Error("not a plan-status file");
      return real;
    } catch {
      throw unavailable("wbs_missing");
    }
  }

  // One run of the script under node: its stdout (a failed run's error keeps it as `stdout`).
  #exec(args, timeout) {
    return this.run(this.nodePath, args, {
      encoding: "utf8",
      timeout,
      maxBuffer: this.maxBytes,
      windowsHide: true,
      env: { ...process.env, NO_COLOR: "1" },
    });
  }

  async #read(args) {
    let stdout;
    try {
      stdout = await this.#exec(args, this.timeoutMs);
    } catch {
      throw unavailable("wbs_failed");
    }
    let tasks;
    try {
      tasks = JSON.parse(String(stdout));
    } catch {
      throw unavailable("wbs_failed");
    }
    if (!Array.isArray(tasks)) throw unavailable("wbs_failed");
    return tasks;
  }
}
