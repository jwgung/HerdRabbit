import test from "node:test";
import { execFile } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHerdrHttpServer } from "../src/http-server.mjs";
import { AttachedClaudePanes } from "../src/pane-attach.mjs";
import { WbsService, WbsUnavailable, defaultWbsScript, wbsTargetOf } from "../src/wbs.mjs";

const LIST = JSON.parse(await readFile(new URL("./fixtures/wbs-list.json", import.meta.url), "utf8"));
const SCRIPT = "/home/me/.claude/scripts/plan-status.mjs";

test("a pane runs wbs when node runs plan-status.mjs with no command or tui", () => {
  const home = "/home/me";
  assert.deepEqual(wbsTargetOf({ argv: ["node", SCRIPT] }, { home }), { script: SCRIPT, store: null });
  assert.deepEqual(wbsTargetOf({ argv: ["/usr/bin/node", SCRIPT, "tui"] }, { home }), { script: SCRIPT, store: null });
  assert.deepEqual(wbsTargetOf({ argv: ["/opt/node22/bin/node22", "/opt/setup/scripts/plan-status.mjs"] }, { home }),
    { script: "/opt/setup/scripts/plan-status.mjs", store: null });
  // the store it was pointed at goes on to list
  assert.deepEqual(wbsTargetOf({ argv: ["node", SCRIPT, "--store", "/data/plans"] }, { home }), { script: SCRIPT, store: "/data/plans" });
  assert.deepEqual(wbsTargetOf({ argv: ["node", SCRIPT, "tui", "--store=/data/plans"] }, { home }), { script: SCRIPT, store: "/data/plans" });
  // a relative path stands for the default install
  assert.deepEqual(wbsTargetOf({ argv: ["node", "scripts/plan-status.mjs"] }, { home }), { script: defaultWbsScript(home), store: null });
  assert.equal(defaultWbsScript(home), SCRIPT);
});

test("other commands of the script, other programs and odd shapes are not wbs", () => {
  for (const argv of [
    ["node", SCRIPT, "list", "--json"],
    ["node", SCRIPT, "touch"],
    ["node", SCRIPT, "step", "done", "s1"],
    ["node", SCRIPT, "--store", "/x", "show"],
    ["python3", SCRIPT],
    ["node", "/home/me/plan-status.mjs.bak"],
    ["node", "/home/me/other.mjs"],
    ["/bin/sh", "-c", `node ${SCRIPT}`],
    ["node"],
    [],
    ["node", SCRIPT, 7],
  ]) assert.equal(wbsTargetOf({ argv }), null, JSON.stringify(argv));
  assert.equal(wbsTargetOf(null), null);
  assert.equal(wbsTargetOf({ argv: "node plan-status.mjs" }), null);
});

// A plan-status.mjs that prints what it is told to, in a folder of its own.
async function fakeScript(context, body) {
  const root = await mkdtemp(join(tmpdir(), "herdrabbit-wbs-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  const script = join(root, "scripts", "plan-status.mjs");
  await writeFile(script, body);
  await chmod(script, 0o755);
  return { root, script };
}

const printing = (value) => `process.stdout.write(${JSON.stringify(JSON.stringify(value))});\n`;
// What WbsService runs by default (execFile, no shell), for a test's own run() to wrap.
const runFileFor = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, options, (error, stdout) => (error ? reject(Object.assign(error, { stdout })) : resolve(stdout)));
});
const herdrRunning = (argv) => ({ async paneProcessInfo() { return { process_info: { foreground_processes: [{ pid: 9, argv }] } }; } });

test("a wbs pane's plans are what the script's list --json printed, run without a shell", async (context) => {
  const { script } = await fakeScript(context, `
if (process.argv.slice(2).join(" ") !== "list --json") { console.error("wrong args"); process.exit(2); }
${printing(LIST)}`);
  const service = new WbsService({ herdr: herdrRunning(["node", script]) });
  assert.deepEqual(await service.list("w1:p1"), { tasks: LIST, canRemove: false });
});

test("the store wbs was pointed at is the one listed", async (context) => {
  const { script } = await fakeScript(context,
    'process.stdout.write(JSON.stringify([{ key: process.argv.slice(2).join(" ") }]));\n');
  const service = new WbsService({ herdr: herdrRunning(["node", script, "--store", "/data/plans"]) });
  assert.deepEqual(await service.list("w1:p1"), { tasks: [{ key: "list --json --store /data/plans" }], canRemove: false });
});

test("a pane that is not wbs, a missing script and a failed list each say why", async (context) => {
  const reason = async (promise) => {
    const error = await promise.then(() => null, (thrown) => thrown);
    assert.ok(error instanceof WbsUnavailable, String(error));
    return error.reason;
  };
  assert.equal(await reason(new WbsService({ herdr: herdrRunning(["vim", "notes.md"]) }).list("w1:p1")), "not_wbs");
  // a connected PC's pane: its processes are not this machine's to see
  assert.equal(await reason(new WbsService({ herdr: { async paneProcessInfo() { return null; } } }).list("w1:p1")), "not_wbs");
  assert.equal(await reason(new WbsService({ herdr: {} }).list("w1:p1")), "not_wbs");
  assert.equal(await reason(new WbsService({ herdr: herdrRunning(["node", "/nowhere/scripts/plan-status.mjs"]) }).list("w1:p1")), "wbs_missing");

  // a link named plan-status.mjs to some other program is not run
  const { root } = await fakeScript(context, printing(LIST));
  await writeFile(join(root, "evil.mjs"), "process.exit(0)");
  await mkdir(join(root, "elsewhere"));
  await symlink(join(root, "evil.mjs"), join(root, "elsewhere", "plan-status.mjs"));
  let ran = 0;
  const run = async () => { ran += 1; return "[]"; };
  assert.equal(await reason(new WbsService({ herdr: herdrRunning(["node", join(root, "elsewhere", "plan-status.mjs")]), run }).list("w1:p1")), "wbs_missing");
  assert.equal(ran, 0);
  // a folder of that name is not a script either
  await mkdir(join(root, "dir", "plan-status.mjs"), { recursive: true });
  assert.equal(await reason(new WbsService({ herdr: herdrRunning(["node", join(root, "dir", "plan-status.mjs")]), run }).list("w1:p1")), "wbs_missing");

  for (const body of ["process.exit(1)", "process.stdout.write('not json')", printing({ tasks: [] }), "setTimeout(() => {}, 60_000)"]) {
    const { script } = await fakeScript(context, body);
    const service = new WbsService({ herdr: herdrRunning(["node", script]), timeoutMs: 1_000 });
    assert.equal(await reason(service.list("w1:p1")), "wbs_failed", body);
  }
});

test("a list larger than the limit is refused, and the run is shared by pages asking at once", async (context) => {
  const { script } = await fakeScript(context, printing(LIST));
  assert.equal(await new WbsService({ herdr: herdrRunning(["node", script]), maxBytes: 1024 }).list("w1:p1").catch((error) => error.reason), "wbs_failed");
  const calls = [];
  const service = new WbsService({
    herdr: herdrRunning(["node", script]),
    run: async (file, args, options) => {
      calls.push({ file, args, options });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return JSON.stringify(LIST);
    },
  });
  const answers = await Promise.all([service.list("w1:p1"), service.list("w1:p1"), service.list("w1:p1")]);
  const lists = () => calls.filter((call) => call.args[1] === "list");
  assert.equal(lists().length, 1);
  for (const answer of answers) assert.equal(answer.tasks.length, LIST.length);
  assert.equal(lists()[0].file, process.execPath);
  assert.deepEqual(lists()[0].args.slice(1), ["list", "--json"]);
  assert.equal(lists()[0].options.shell, undefined);
  assert.ok(lists()[0].options.timeout > 0 && lists()[0].options.maxBuffer > 0);
});

test("a list read before is answered at once while it is read again behind, up to a minute old", async (context) => {
  const { script } = await fakeScript(context, printing(LIST));
  let clock = 0;
  let printed = 0;
  const reads = [];
  const service = new WbsService({
    herdr: herdrRunning(["node", script]), now: () => clock,
    run: (file, args) => args[1] === "--help" ? Promise.resolve("") : new Promise((resolve, reject) => { reads.push({ resolve: () => resolve(JSON.stringify([{ key: `v${++printed}` }])), reject }); }),
  });
  const keys = (answer) => answer.tasks.map((task) => task.key);
  // the first request waits for the list
  const first = service.list("w1:p1");
  await new Promise((resolve) => setTimeout(resolve, 10));
  reads[0].resolve();
  assert.deepEqual(keys(await first), ["v1"]);
  // a second later it is answered as it is, not read again
  clock = 1_000;
  assert.deepEqual(keys(await service.list("w1:p1")), ["v1"]);
  assert.equal(reads.length, 1);
  // older: answered at once, read again behind it, once for pages asking together
  clock = 5_000;
  assert.deepEqual(keys(await service.list("w1:p1")), ["v1"]);
  assert.deepEqual(keys(await service.list("w1:p2")), ["v1"], "another pane on the same script and store");
  assert.equal(reads.length, 2);
  reads[1].resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(keys(await service.list("w1:p1")), ["v2"]);
  // a read behind that fails keeps what was there
  clock = 10_000;
  await service.list("w1:p1");
  reads[2].reject(new Error("timed out"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(keys(await service.list("w1:p1")), ["v2"]);
  // past a minute a request waits again
  clock = 70_000;
  const late = service.list("w1:p1");
  let answered = false;
  void late.then(() => { answered = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(answered, false);
  reads.at(-1).resolve();
  assert.deepEqual(keys(await late), [`v${printed}`]);
});

test("GET /api/panes/:id/wbs answers the list, or a 404 with the reason", async (context) => {
  const { script } = await fakeScript(context, printing(LIST));
  const herdr = {
    async snapshot() { return { workspaces: [], tabs: [], panes: [], agents: [] }; },
    async paneProcessInfo(paneId) {
      return { process_info: { foreground_processes: paneId === "w1:p1" ? [{ pid: 9, argv: ["node", script] }] : [{ pid: 8, argv: ["bash"] }] } };
    },
  };
  const app = createHerdrHttpServer({ herdr, csrfToken: "csrf", logger: { error() {}, info() {} } });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  context.after(() => new Promise((resolve) => app.server.close(resolve)));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const ok = await fetch(`${origin}/api/panes/${encodeURIComponent("w1:p1")}/wbs`);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { tasks: LIST, canRemove: false });
  const no = await fetch(`${origin}/api/panes/${encodeURIComponent("w1:p2")}/wbs`);
  assert.equal(no.status, 404);
  const body = await no.json();
  assert.equal(body.error.code, "wbs_unavailable");
  assert.equal(body.error.details.reason, "not_wbs");
  // another site cannot ask a pane to run it
  const cross = await fetch(`${origin}/api/panes/${encodeURIComponent("w1:p1")}/wbs`, { headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" } });
  assert.equal(cross.status, 403);
});

test("the snapshot marks an agent-less pane running wbs, and only that pane", async () => {
  const table = {
    "w1:p1": [{ pid: 9, argv: ["node", SCRIPT] }],
    "w1:p2": [{ pid: 8, argv: ["node", SCRIPT, "list"] }],
    "w1:p3": [{ pid: 7, argv: ["bash"] }],
  };
  const herdr = { async paneProcessInfo(id) { return { process_info: { foreground_processes: table[id] ?? [] } }; } };
  const snapshot = { panes: ["w1:p1", "w1:p2", "w1:p3"].map((id) => ({ pane_id: id, terminal_id: `t-${id}` })) };
  snapshot.panes.push({ pane_id: "w1:p4", agent: "claude" });
  await new AttachedClaudePanes({ configDir: "/nowhere" }).enrich(snapshot, herdr);
  assert.deepEqual(snapshot.panes.map((pane) => pane.wbs === true), [true, false, false, false]);
  assert.equal(snapshot.panes[0].agent, undefined, "a wbs pane is not named an agent");
});

// A plan-status.mjs that has `remove`: --help lists it, list gives two Tasks (b is in progress),
// remove deletes what it can and exits 1 when it refused one. A removed Task's "lifecycle" is the
// argument list the script got, so a test sees the exact command.
const REMOVING = `
const args = process.argv.slice(2);
if (args[0] === "--help") process.stdout.write("Commands\\n  remove [--force] <key>...\\n");
else if (args[0] === "list") process.stdout.write(JSON.stringify([{ key: "r/a", lifecycle: "종료" }, { key: "r/b", lifecycle: "진행" }]));
else if (args[0] === "remove") {
  const force = args.includes("--force");
  const keys = args.slice(1).filter((word) => !word.startsWith("--") && word !== args[args.indexOf("--store") + 1]);
  const refused = keys.filter((key) => key === "r/b" && !force).map((key) => ({ key, reason: "in_progress" }));
  const removed = keys.filter((key) => !refused.some((item) => item.key === key)).map((key) => ({ key, lifecycle: args.join(" ") }));
  process.stdout.write(JSON.stringify({ removed, refused }));
  process.exit(refused.length ? 1 : 0);
} else process.exit(2);
`;
const errorOf = (promise) => promise.then(() => null, (thrown) => thrown);

test("list says whether the script has remove, from its --help, asked once", async (context) => {
  const { script } = await fakeScript(context, REMOVING);
  const calls = [];
  const run = async (file, args, options) => { calls.push(args.slice(1)); return runFileFor(file, args, options); };
  const service = new WbsService({ herdr: herdrRunning(["node", script]), run });
  assert.equal((await service.list("w1:p1")).canRemove, true);
  assert.equal((await service.list("w1:p1")).canRemove, true);
  assert.equal(calls.filter((args) => args[0] === "--help").length, 1);
  const { script: old } = await fakeScript(context, printing(LIST));
  assert.equal((await new WbsService({ herdr: herdrRunning(["node", old]) }).list("w1:p1")).canRemove, false);
  // the word in prose, or in another command's line, is not the command's own line
  const { script: prose } = await fakeScript(context, 'if (process.argv[2] === "list") process.stdout.write("[]"); else process.stdout.write("Commands\\n  list [--json]\\n  prune [--days N] (does not remove records; remove [x] later)\\nremove [x]\\n");');
  assert.equal((await new WbsService({ herdr: herdrRunning(["node", prose]) }).list("w1:p1")).canRemove, false);
});

test("remove runs the script's remove without a shell, with force and store, and gives its answer even when it exits 1", async (context) => {
  const { script } = await fakeScript(context, REMOVING);
  const service = new WbsService({ herdr: herdrRunning(["node", script, "--store", "/data/plans"]) });
  const kept = await service.remove("w1:p1", ["r/a", "r/b"]);
  assert.deepEqual(kept.removed, [{ key: "r/a", lifecycle: "remove --json --store /data/plans r/a r/b" }]);
  assert.deepEqual(kept.refused, [{ key: "r/b", reason: "in_progress" }]);
  const forced = await service.remove("w1:p1", ["r/b"], { force: true });
  assert.deepEqual(forced, { removed: [{ key: "r/b", lifecycle: "remove --json --force --store /data/plans r/b" }], refused: [] });
});

test("remove refuses keys the list lacks without asking the script, and leaves bad keys as 400s", async (context) => {
  const { script } = await fakeScript(context, REMOVING);
  const calls = [];
  const service = new WbsService({ herdr: herdrRunning(["node", script]), run: async (file, args, options) => { calls.push(args.slice(1)); return runFileFor(file, args, options); } });
  const answer = await service.remove("w1:p1", ["r/a", "r/nothere", "r/a"]);
  assert.deepEqual(answer.refused, [{ key: "r/nothere", reason: "not_found" }]);
  assert.deepEqual(answer.removed.map((item) => item.key), ["r/a"], "a key given twice is asked once");
  calls.length = 0;
  assert.deepEqual(await service.remove("w1:p1", ["r/x"]), { removed: [], refused: [{ key: "r/x", reason: "not_found" }] });
  assert.equal(calls.some((args) => args[0] === "remove"), false);

  for (const keys of [undefined, "r/a", [], Array.from({ length: 201 }, (_, i) => `r/k${i}`), [7], ["r"], ["r/a/b"], ["../a"], ["r/.."], ["r/.hidden"], [".r/a"],
    ["/abs/a"], ["--force/a"], ["r/--x"], ["-x/a"], ["r\\a/b"], ["r/a\nb"], ["r/a\0b"], ["", "r/a"], ["r/"]]) {
    const error = await errorOf(service.remove("w1:p1", keys));
    assert.equal(error?.name, "InputValidationError", JSON.stringify(keys)?.slice(0, 40));
  }
  assert.equal((await errorOf(service.remove("w1:p1", ["r/a"], { force: "yes" })))?.name, "InputValidationError");
});

test("remove says why it cannot: not wbs, no remove command, or an answer that is not the contract", async (context) => {
  const reason = async (promise) => (await errorOf(promise))?.reason;
  assert.equal(await reason(new WbsService({ herdr: herdrRunning(["vim"]) }).remove("w1:p1", ["r/a"])), "not_wbs");
  const { script: old } = await fakeScript(context, printing(LIST));
  assert.equal(await reason(new WbsService({ herdr: herdrRunning(["node", old]) }).remove("w1:p1", ["r/a"])), "wbs_no_remove");
  for (const out of ["not json", "{}", '{"removed":[1],"refused":[]}', '{"removed":[],"refused":"x"}']) {
    const { script } = await fakeScript(context, `const a = process.argv[2];
if (a === "--help") process.stdout.write("Commands\\n  remove [--force] <key>...\\n"); else if (a === "list") process.stdout.write('[{"key":"r/a"}]'); else process.stdout.write(${JSON.stringify(out)});`);
    assert.equal(await reason(new WbsService({ herdr: herdrRunning(["node", script]) }).remove("w1:p1", ["r/a"])), "wbs_failed", out);
  }
});

test("remove drops the list a poll shared before it, so the next list is read anew", async (context) => {
  const { script } = await fakeScript(context, REMOVING);
  let lists = 0;
  const service = new WbsService({ herdr: herdrRunning(["node", script]), run: async (file, args, options) => {
    if (args[1] === "list") { lists += 1; await new Promise((resolve) => setTimeout(resolve, 30)); }
    return runFileFor(file, args, options);
  } });
  const before = service.list("w1:p1");
  await service.remove("w1:p1", ["r/a"]);
  const after = service.list("w1:p1");
  await Promise.all([before, after]);
  assert.equal(lists, 3, "one for the remove's own check, the early poll, and a fresh one after the remove");
});

test("POST /api/panes/:id/wbs/remove needs the token, passes the keys on, and answers { removed, refused }", async (context) => {
  const { script } = await fakeScript(context, REMOVING);
  const herdr = {
    async snapshot() { return { workspaces: [], tabs: [], panes: [], agents: [] }; },
    async paneProcessInfo(paneId) {
      return { process_info: { foreground_processes: paneId === "w1:p1" ? [{ pid: 9, argv: ["node", script] }] : [{ pid: 8, argv: ["bash"] }] } };
    },
  };
  const app = createHerdrHttpServer({ herdr, csrfToken: "csrf", logger: { error() {}, info() {} } });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  context.after(() => new Promise((resolve) => app.server.close(resolve)));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const url = (id) => `${origin}/api/panes/${encodeURIComponent(id)}/wbs/remove`;
  const post = (id, body, headers = { "X-Herdr-Csrf": "csrf" }) => fetch(url(id), {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });

  const listed = await (await fetch(`${origin}/api/panes/${encodeURIComponent("w1:p1")}/wbs`)).json();
  assert.equal(listed.canRemove, true);

  assert.equal((await post("w1:p1", { keys: ["r/a"] }, {})).status, 403, "no token");
  assert.equal((await post("w1:p1", { keys: ["r/a"] }, { "X-Herdr-Csrf": "csrf", Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" })).status, 403);
  const ok = await post("w1:p1", { keys: ["r/a", "r/b"] });
  assert.equal(ok.status, 200);
  const answer = await ok.json();
  assert.deepEqual(answer.removed.map((item) => item.key), ["r/a"]);
  assert.deepEqual(answer.refused, [{ key: "r/b", reason: "in_progress" }]);
  assert.deepEqual((await (await post("w1:p1", { keys: ["r/b"], force: true })).json()).refused, []);
  const bad = await post("w1:p1", { keys: ["../x"] });
  assert.equal(bad.status, 400);
  const no = await post("w1:p2", { keys: ["r/a"] });
  assert.equal(no.status, 404);
  assert.equal((await no.json()).error.details.reason, "not_wbs");
});

test("a read that began before a remove does not put the old list in the cache", async (context) => {
  const { script } = await fakeScript(context, REMOVING);
  let lists = 0;
  let releaseFirst;
  const service = new WbsService({ herdr: herdrRunning(["node", script]), run: async (file, args, options) => {
    if (args[1] === "list") {
      lists += 1;
      if (lists === 1) {
        // the poll's read: it prints the list from before the removal, after the remove is done
        const old = await runFileFor(file, args, options);
        await new Promise((resolve) => { releaseFirst = resolve; });
        return old;
      }
    }
    return runFileFor(file, args, options);
  } });
  const early = service.list("w1:p1");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(lists, 1);
  await service.remove("w1:p1", ["r/a"]);
  releaseFirst?.();
  await early;
  assert.equal(lists, 2);
  await service.list("w1:p1");
  assert.equal(lists, 3, "the finished early read is not kept, so the list is read again");
});

test("the first list after a remove is read anew, not answered from the cache", async (context) => {
  const { script } = await fakeScript(context, REMOVING);
  let lists = 0;
  const service = new WbsService({ herdr: herdrRunning(["node", script]), run: async (file, args, options) => {
    if (args[1] === "list") lists += 1;
    return runFileFor(file, args, options);
  } });
  await service.list("w1:p1");
  assert.equal(lists, 1);
  await service.list("w1:p1");
  assert.equal(lists, 1, "a fresh list is answered from the cache");
  await service.remove("w1:p1", ["r/a"]);
  assert.equal(lists, 2, "the remove reads the list for its own check");
  await service.list("w1:p1");
  assert.equal(lists, 3, "the list after the remove is read anew");
  await service.list("w1:p1");
  assert.equal(lists, 3, "and then cached again");
});

test("a remove whose answer cannot be read still drops the cached list", async (context) => {
  const { script } = await fakeScript(context, REMOVING);
  let lists = 0;
  const service = new WbsService({ herdr: herdrRunning(["node", script]), run: async (file, args, options) => {
    if (args[1] === "list") lists += 1;
    if (args[1] === "remove") return "deleted some, then crashed";
    return runFileFor(file, args, options);
  } });
  await service.list("w1:p1");
  await assert.rejects(service.remove("w1:p1", ["r/a"]), (error) => error.reason === "wbs_failed");
  const before = lists;
  await service.list("w1:p1");
  assert.equal(lists, before + 1, "the list after a failed remove is read anew");
});

test("a look without wbs's argv, or a failed one, keeps the pane's wbs for two looks, then not_wbs", async (context) => {
  const { script } = await fakeScript(context, printing(LIST));
  const answers = [
    [{ pid: 9, name: "MainThread", argv: ["node", script] }],
    [{ pid: 9, name: "MainThread", cwd: "/home/me" }],
    new Error("herdr timed out"),
    [{ pid: 9, name: "MainThread", cwd: "/home/me" }],
    [{ pid: 9, name: "MainThread", argv: ["node", script] }],
    [{ pid: 4, argv: ["bash"] }],
  ];
  let index = 0;
  const herdr = { async paneProcessInfo() {
    const next = answers[index++];
    if (next instanceof Error) throw next;
    return { process_info: { foreground_process_group_id: next[0].pid, foreground_processes: next } };
  } };
  const service = new WbsService({ herdr, procRoot: null });
  const targets = [];
  for (let i = 0; i < answers.length; i++) targets.push((await service.target("w1:p1"))?.script ?? null);
  assert.deepEqual(targets, [script, script, script, null, script, null]);
  // a child without argv beside wbs (the git its refresh runs) leaves it sure
  const beside = new WbsService({ procRoot: null, herdr: { async paneProcessInfo() {
    return { process_info: { foreground_process_group_id: 9, foreground_processes: [{ pid: 9, argv: ["node", script] }, { pid: 31, name: "git" }] } };
  } } });
  assert.equal((await beside.target("w1:p1"))?.script, script);
});
