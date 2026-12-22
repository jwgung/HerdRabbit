import { Readable, Transform, pipeline } from "node:stream";
import { HerdrCommandError, TERMINAL_ID, createdProject, createdTab, validation } from "./herdr-client.mjs";
import { validSize } from "./pane-attachments.mjs";
import { FileAccessError, UNKNOWN_SIZE_STREAM_BYTES } from "./file-browser.mjs";
import { LINK_PROTOCOL, ResponseTooLarge, checkLinkCompatibility, normalizeLinkSnapshot, readLimitedText } from "./link-protocol.mjs";
import { AiAccountError } from "./ai-accounts.mjs";
import { subscribeLinkStatuses } from "./link-status-stream.mjs";
import { MAX_LINK_ATTACHES, openRemotePty } from "./link-attach.mjs";
import { ConversationError, ConversationUnavailable, HistoryChanged, TOOL_ID } from "./conversation/pages.mjs";
import { cleanCheck, cleanRunStatus } from "./app-update.mjs";
import { cleanHerdrCheck, cleanHerdrRunStatus } from "./herdr-update.mjs";
import { knownAgentNames } from "./agent-launch.mjs";
import { cleanSessionList } from "./agent-sessions.mjs";
import { HttpError } from "./http-basics.mjs";
import { FOLDER_CODES, FolderError } from "./project-folder.mjs";
import {
  WORKTREE_REFUSAL_CODES, validateBaseRef, validateBranchName, validateForce, validateWorktreePath, worktreeList, worktreeText,
} from "./herdr-worktrees.mjs";
import {
  cleanConfigCheck, cleanConfigFile, cleanDefaultConfig, cleanDiagnostics, cleanHerdrSettings,
  validateChannel, validateConfigText, validateConfigVersion, validateIntegrationAction, validateIntegrationName,
} from "./herdr-settings.mjs";
import {
  cleanOpenedPane, cleanPluginLogs, cleanPluginLog, cleanPluginState, cleanText, validateLogLimit, validatePluginActionId, validatePluginId,
  validatePluginPaneId, validatePluginRef, validatePluginSource,
} from "./herdr-plugins.mjs";
import { isFolderRequest, invalidFolder } from "./project-folder.mjs";

// fileIdle: how long a file being passed on may go quiet before it fails
const TIMEOUTS = { hello: 5_000, snapshot: 8_000, read: 6_000, write: 6_000, fileIdle: 60_000 };
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
// Listing runs `herdr plugin list` there, and starting a change lists too.
const PLUGIN_READ_TIMEOUT_MS = 20_000;
const PLUGIN_WRITE_TIMEOUT_MS = 40_000;
// Usage starts the CLI there and waits on it (src/ai-usage.mjs RUN_TIMEOUT_MS), and a little longer.
const AI_USAGE_TIMEOUT_MS = 50_000;
// What an older PC, without the route, answers.
const USAGE_CODES = new Set(["not_found"]);
// A worktree change waits on Git there (src/herdr-client.mjs WORKTREE_TIMEOUT_MS), and a little longer.
const WORKTREE_WRITE_TIMEOUT_MS = 65_000;
// Evening a layout out is a few resizes in a row on that PC.
const PANE_LAYOUT_TIMEOUT_MS = 30_000;
// A pane change that PC refused for a reason the page shows as it would its own.
const PANE_LAYOUT_CODES = new Set(["split_session", "pane_split_failed", "pane_not_found", "invalid_input"]);
// A save checks the config twice and reloads Herdr there.
const HERDR_SETTINGS_TIMEOUT_MS = 40_000;
// A refusal is a short JSON error; nothing a connected PC says about one needs more.
const MAX_ERROR_BYTES = 64 * 1024;

function linkError(code, message, cause) {
  return new HerdrCommandError(message, { code, cause });
}

// What a connected PC on an older HerdRabbit cannot do over the link.
function tooOld(address, what) {
  return linkError("link_unsupported", `HerdRabbit at ${address} is too old for ${what}; update it there.`);
}

// What a terminal lookup may say and keep saying here: a pane that is gone ends
// the attach for good, and a PC that cannot attach is mirrored instead.
const FIND_CODES = new Set(["stale_content", "pane_not_found", "invalid_herdr_response", "herdr_timeout", "not_found"]);
const TERMINAL_CODES = new Set(["pane_not_found", "pane_not_restored", "no_terminal", "attach_unsupported", "not_found"]);
const gridSize = (value) => validSize(value) ? value : undefined;
// Why a connected PC would not start its update, passed on with its code.
const UPDATE_CODES = new Set([
  "update_running", "too_many_requests", "update_check_failed", "up_to_date", "update_blocked", "update_start_failed",
]);

// Why a connected PC would not change a plugin, passed on with its status and
// code: the person sees the PC's own reason.
const PLUGIN_CODES = new Set([
  "invalid_plugin_id", "invalid_plugin_source", "invalid_plugin_ref", "plugin_not_found", "plugin_protected",
  "plugin_busy", "plugin_not_updatable", "plugin_list_failed", "plugins_unavailable", "password_auth_required",
  "invalid_plugin_action", "invalid_plugin_pane", "invalid_log_limit", "plugin_action_not_found", "plugin_pane_not_found",
  "plugin_disabled", "plugin_not_linked", "plugin_exists", "plugin_manifest_missing", "plugin_action_failed",
  "plugin_pane_failed", "plugin_log_failed", "pane_required", "pane_not_found",
]);

// Why a connected PC would not read or change its Herdr settings, passed on
// with its status and code; a refused config keeps Herdr's diagnostics.
const HERDR_SETTINGS_CODES = new Set([
  "invalid_channel", "invalid_integration", "integration_not_found", "invalid_config", "invalid_config_version",
  "config_too_large", "config_changed", "config_invalid", "config_write_failed", "herdr_settings_busy",
  "herdr_settings_failed", "herdr_change_failed", "herdr_config_unknown", "herdr_settings_unavailable",
  "password_auth_required",
]);

// What a connected PC answers about one pane's conversation and this hub
// passes on as it is: why there is none, a cursor from another transcript,
// a malformed cursor or tool id, a tool call without output.
const CONVERSATION_CODES = new Set(["invalid_cursor", "invalid_tool_id", "tool_output_not_found", "invalid_path"]);
const REASON = /^[a-z_]{1,64}$/u;
// A page's version (its ETag) and a change signature: short base64url hashes.
const VERSION = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_VERSIONS = 16;

// The If-None-Match a connected PC is sent for the versions a browser named.
function ifNoneMatchHeader(versions) {
  if (versions === "*" || (Array.isArray(versions) && versions.includes("*"))) return "*";
  const list = (Array.isArray(versions) ? versions : [versions])
    .filter((version) => typeof version === "string" && VERSION.test(version)).slice(0, MAX_VERSIONS);
  return list.length > 0 ? list.map((version) => `"${version}"`).join(", ") : null;
}

// What a connected PC said about a pane's conversation, as the error this
// hub's own conversation service would have thrown; null for anything else.
function conversationRefusal(status, error) {
  if (error?.code === "conversation_unavailable") {
    const reason = error.details?.reason;
    return new ConversationUnavailable(typeof reason === "string" && REASON.test(reason) ? reason : "unknown");
  }
  if (error?.code === "history_changed") return new HistoryChanged();
  if (CONVERSATION_CODES.has(error?.code) && status >= 400 && status < 500) {
    return new ConversationError(status, error.code, readable(error.message) || "The connected PC refused that.");
  }
  return null;
}

const MAX_ID_LENGTH = 512;
const movedId = (value) => typeof value === "string" && value !== "" && value.length <= MAX_ID_LENGTH && !value.includes("!");

// A move's answer names the tab and panes it made; anything else is dropped
// before the hub puts its own prefix on them.
function movedResult(value, tabId) {
  const moved = value && typeof value === "object" ? value : {};
  return {
    tab_id: movedId(moved.tab_id) ? moved.tab_id : tabId,
    panes: (Array.isArray(moved.panes) ? moved.panes : []).slice(0, 64)
      .filter((pane) => movedId(pane?.from) && movedId(pane?.to))
      .map(({ from, to }) => ({ from, to })),
    reordered: moved.reordered === true,
  };
}

// Anything the connected PC says reaches a status line in the sidebar, so it is trimmed
// and stripped of anything that would smear a log or a heading.
function readable(text) {
  return String(text ?? "").replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 200);
}

function transportError(error, address) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") {
    return linkError("link_timeout", `HerdRabbit at ${address} did not answer in time.`, error);
  }
  const code = error?.cause?.code || error?.code;
  if (code === "CERT_HAS_EXPIRED" || String(code).startsWith("ERR_TLS") || String(code).startsWith("UNABLE_TO_")) {
    return linkError("link_tls", `The HTTPS certificate at ${address} was rejected.`, error);
  }
  return linkError("link_unreachable",
    `Could not reach HerdRabbit at ${address}. Check the address and that HerdRabbit is running there.`, error);
}


// The only detail an account refusal carries is which panes a switch would
// affect; anything else a connected PC sends is dropped.
function accountDetails(details) {
  if (!Array.isArray(details?.panes)) return undefined;
  return {
    panes: details.panes.slice(0, 64).filter((pane) => typeof pane?.paneId === "string").map((pane) => ({
      paneId: pane.paneId.slice(0, 512),
      label: typeof pane.label === "string" ? readable(pane.label) : null,
    })),
  };
}

// Passes bytes through, failing once more than `limit` has gone by.
// A file that stops arriving -- headers, then silence -- would hold the
// download open for ever; one quiet for `idleMs` fails instead. The clock runs
// only while the reader is asking for more, so a reader that pauses (a slow
// browser, backpressure) does not count as the PC going quiet.
function capped(limit, idleMs) {
  let seen = 0;
  let timer = null;
  const stream = new Transform({
    transform(chunk, encoding, callback) {
      clearTimeout(timer);
      seen += chunk.length;
      if (seen > limit) {
        callback(new FileAccessError(502, "link_error", "The connected PC sent more of that file than it should have."));
        return;
      }
      callback(null, chunk);
    },
    flush(callback) { clearTimeout(timer); callback(); },
    destroy(error, callback) { clearTimeout(timer); callback(error); },
  });
  const read = stream._read.bind(stream);
  stream._read = (size) => {
    clearTimeout(timer);
    timer = setTimeout(() => stream.destroy(new FileAccessError(504, "link_timeout", "The connected PC stopped sending that file.")), idleMs);
    timer.unref?.();
    read(size);
  };
  return stream;
}

// `Content-Range: bytes <start>-<end>/<size>` is where a partial answer keeps
// both numbers the caller needs: how much came back, and how big the file is.
//
// The bytes are counted as they pass: a connected PC may not send more than it said,
// nor more than `maxBytes`, nor -- saying nothing -- more than a file of
// unknown size may be. One that does is cut off with an error, so the
// download fails rather than ends looking whole.
function linkedFile(response, path, maxBytes = Infinity, idleMs = TIMEOUTS.fileIdle) {
  const named = response.headers.get("x-herdr-file-name");
  const length = response.headers.get("content-length");
  const served = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(response.headers.get("content-range") ?? "");
  const range = served ? { start: Number(served[1]), end: Number(served[2]) } : null;
  const declared = length === null ? null : Number(length);
  const limit = Math.min(maxBytes, Number.isFinite(declared) ? declared : UNKNOWN_SIZE_STREAM_BYTES);
  let name = String(path).split("/").pop();
  if (named) {
    try { name = decodeURIComponent(named); } catch { /* keep the name from the path */ }
  }
  return {
    name,
    path,
    size: served ? Number(served[3]) : declared,
    range,
    length: declared,
    stream: pipeline(Readable.fromWeb(response.body), capped(limit, idleMs), () => {}),
  };
}

// The hub's half of a link: this PC asking another PC's Connect PC port. It is constructed synchronously because
// MultiServerClient builds clients inside syncEntries and expects an object,
// not a promise, so nothing here touches the network until it is called.
export class LinkClient {
  #handshake = null;
  // What the PC said it answers beyond the base protocol (its hello's features).
  #features = new Set();
  // What the other PC last said it runs, kept when it could not be connected
  // too, so Details can show both sides' versions.
  #remote = null;

  constructor({ profile, hubVersion, fetchImpl = globalThis.fetch, subscribe = subscribeLinkStatuses, maxTransferBytes = Infinity, timeouts = TIMEOUTS }) {
    this.profile = profile;
    this.maxTransferBytes = maxTransferBytes;
    this.timeouts = { ...TIMEOUTS, ...timeouts };
    this.address = profile.address;
    this.hubVersion = hubVersion;
    this.fetchImpl = fetchImpl;
    this.subscribe = subscribe;
    this.controllers = new Set();
    this.stops = new Set();
    this.ptys = new Set();
  }

  info() {
    return {
      transport: "link",
      version: this.#remote?.version ?? null,
      protocol: this.#remote?.protocol ?? null,
      herdrVersion: this.#handshake?.herdrVersion ?? null,
    };
  }

  // One call to the connected PC. The clock runs until `done` is called -- after the
  // body is read, for an answer that is read whole -- so a connected PC that answers
  // its headers and then trickles cannot hold a request open for good.
  async #open(path, { method = "GET", body, headers = {}, timeoutMs, duplex }) {
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(new DOMException("The connected PC did not answer in time.", "TimeoutError")), timeoutMs);
    timer.unref?.();
    const done = () => {
      clearTimeout(timer);
      this.controllers.delete(controller);
    };
    let response;
    try {
      // A redirect is not followed: it could send the hub anywhere.
      response = await this.fetchImpl(`${this.address}${path}`, {
        method, headers, body, duplex, redirect: "manual", signal: controller.signal,
      });
    } catch (error) {
      done();
      throw transportError(error, this.address);
    }
    // 304 is the one 3xx that is an answer: an unchanged conversation page.
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      await response.body?.cancel().catch(() => {});
      done();
      throw linkError("link_error", `HerdRabbit at ${this.address} answered with a redirect, which this hub does not follow.`);
    }
    return { response, done, abort: () => controller.abort() };
  }

  // An answer read whole, never past `limit` bytes, within the call's clock.
  async #readBody({ response, done, abort }, limit) {
    try {
      return await readLimitedText(response, limit);
    } catch (error) {
      abort();
      if (error instanceof ResponseTooLarge) {
        throw linkError("link_error", `HerdRabbit at ${this.address} sent more than this hub will read.`);
      }
      throw transportError(error, this.address);
    } finally {
      done();
    }
  }

  // Nothing is asked of a PC before its link protocol is known to match: the
  // snapshot carries the handshake, and anything else asked first says hello.
  async #ready() {
    if (this.#handshake) return;
    this.#verify(await this.#request("/api/link/hello", { timeoutMs: this.timeouts.hello, checked: true }));
  }

  async #request(path, { method = "GET", body, timeoutMs = this.timeouts.read, accountErrors = false, pluginErrors = false, settingsErrors = false, folderErrors = false, checked = false, codes = null } = {}) {
    if (!checked) await this.#ready();
    const call = await this.#open(path, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs,
    });
    const response = call.response;
    const text = await this.#readBody(call, MAX_RESPONSE_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { /* handled below */ }

    if (!response.ok) {
      // An account refusal keeps its own status and code, so "that account is
      // active" is not flattened into "the connected PC is broken".
      const refusal = payload?.error;
      if (pluginErrors && PLUGIN_CODES.has(refusal?.code)) {
        const status = response.status >= 400 && response.status < 600 ? response.status : 502;
        throw new HttpError(status, refusal.code, readable(refusal.message) || "That PC refused the plugin change.");
      }
      if (settingsErrors && HERDR_SETTINGS_CODES.has(refusal?.code)) {
        const status = response.status >= 400 && response.status < 600 ? response.status : 502;
        const diagnostics = refusal.code === "config_invalid" && typeof refusal.details?.diagnostics === "string"
          ? { diagnostics: cleanDiagnostics(refusal.details.diagnostics) } : undefined;
        throw new HttpError(status, refusal.code, readable(refusal.message) || "That PC refused the change to Herdr.", diagnostics);
      }
      // A folder that PC does not have is the asker's mistake, not a broken link.
      if (folderErrors && response.status === 400 && FOLDER_CODES.has(refusal?.code)) {
        throw new FolderError(refusal.code, readable(refusal.message) || "That folder cannot be used on that PC.");
      }
      if (codes?.has(refusal?.code)) {
        throw linkError(refusal.code, readable(refusal.message) || `HerdRabbit at ${this.address} returned ${response.status}.`);
      }
      if (accountErrors && response.status < 500 && typeof refusal?.code === "string" &&
          /^[a-z_]{1,64}$/u.test(refusal.code) && refusal.code !== "not_found" &&
          response.status !== 401 && response.status !== 403) {
        throw new AiAccountError(refusal.code, readable(refusal.message) || "The server refused that change.", {
          status: response.status,
          details: accountDetails(refusal.details),
        });
      }
      // The page's own port asks for a login; that is the wrong port, not a refusal.
      if (response.status === 401 && payload?.error?.code === "authentication_required") {
        throw linkError("link_not_linked",
          `${this.address} is a HerdRabbit page, not its Connect PC port. Use the address its Connect PC setting shows.`);
      }
      if (response.status === 401 || response.status === 403) {
        throw linkError("link_unauthorized", payload?.error?.code === "peer_not_allowed"
          ? `HerdRabbit at ${this.address} does not accept other PCs yet. Add this PC to its allowed list there.`
          : `HerdRabbit at ${this.address} does not allow this PC. Add this PC to its allowed list there.`);
      }
      if (response.status === 404) {
        throw linkError("link_not_linked",
          `${this.address} answered, but not as a HerdRabbit Connect PC port.`);
      }
      const message = readable(payload?.error?.message) || `HerdRabbit at ${this.address} returned ${response.status}.`;
      throw linkError(payload?.error?.code?.startsWith?.("link_") ? payload.error.code : "link_error", message);
    }
    if (payload === null || typeof payload !== "object") {
      throw linkError("link_not_herdrabbit", `That address answered, but it is not a HerdRabbit server.`);
    }
    return payload;
  }

  #verify(hello) {
    const result = checkLinkCompatibility(
      { hubVersion: this.hubVersion, hubProtocol: LINK_PROTOCOL, serverName: `"${this.profile.name}"` },
      hello,
    );
    this.#remote = result.version ? { version: result.version, protocol: result.protocol ?? null } : null;
    if (!result.ok) {
      this.#handshake = null;
      throw linkError(result.code, result.reason);
    }
    this.#handshake = result;
    this.#features = new Set((Array.isArray(hello?.features) ? hello.features : [])
      .filter((feature) => typeof feature === "string" && /^[a-z_]{1,32}$/u.test(feature)).slice(0, 32));
  }

  async snapshot() {
    // The handshake rides along, so an incompatible connected PC is caught on the same
    // poll that would have merged its records.
    const body = await this.#request("/api/link/snapshot", { timeoutMs: this.timeouts.snapshot, checked: true });
    this.#verify(body.hello);
    return normalizeLinkSnapshot(body.snapshot);
  }

  // `source` reaches the PC too, so a prompt card there reads the region
  // herdr reads agent states from, as it would here; a PC from before this
  // ignores it.
  async readPane(paneId, { lines = 160, format = "ansi", source } = {}) {
    const query = new URLSearchParams({ lines: String(lines), format });
    if (source !== undefined) query.set("source", source);
    const body = await this.#request(`/api/link/panes/${encodeURIComponent(paneId)}/output?${query}`);
    return typeof body.output === "string" ? body.output : "";
  }

  async sendText(paneId, text, { submit = false } = {}) {
    return this.#request(`/api/link/panes/${encodeURIComponent(paneId)}/text`, {
      method: "POST", body: { text, submit }, timeoutMs: this.timeouts.write,
    });
  }

  // A connected PC's terminal attaches for real: that PC runs the attach on its
  // own pty, and this hub relays it over a WebSocket on the same Connect PC
  // port (src/link-attach.mjs). The target has no command: PaneAttachments'
  // spawner sees `remote` and opens that instead. A PC from before this could
  // attach answers not_found, and its panes stay mirrored.
  async terminalTarget(paneId, timeoutMs = this.timeouts.read) {
    const path = `/api/link/panes/${encodeURIComponent(paneId)}`;
    let body;
    try {
      body = await this.#request(`${path}/terminal`, { timeoutMs: Math.min(timeoutMs, this.timeouts.read), codes: TERMINAL_CODES });
    } catch (error) {
      if (error.code === "not_found") throw linkError("attach_unsupported", `HerdRabbit at ${this.address} is too old to attach its terminals.`);
      throw error;
    }
    if (typeof body.terminal_id !== "string" || !TERMINAL_ID.test(body.terminal_id)) {
      throw linkError("no_terminal", "The pane has no terminal");
    }
    return {
      // `host` and `limit`: that PC runs only so many attaches at a time.
      remote: { open: (options) => this.#openTerminal(path, options), host: this.address, limit: MAX_LINK_ATTACHES },
      command: null,
      args: [],
      env: {},
      terminalId: body.terminal_id,
      cols: gridSize(body.cols),
      rows: gridSize(body.rows),
    };
  }

  #openTerminal(path, { cols, rows, takeover = false, onData, onExit }) {
    const query = new URLSearchParams({ cols: String(cols), rows: String(rows) });
    if (takeover) query.set("takeover", "1");
    // The same address, same checks, as every other call: only the scheme is a socket's.
    const address = this.address.replace(/^http(s?):/u, "ws$1:");
    const pty = openRemotePty({
      url: `${address}${path}/attach?${query}`,
      onData,
      onExit: (code) => { this.ptys.delete(pty); onExit(code); },
    });
    this.ptys.add(pty);
    return pty;
  }

  // Find and reveal run on the connected PC, against its own Herdr; a history
  // that changed since the match before stays a 409 stale_content here too.
  async paneFind(paneId, request) {
    return this.#search(`/api/link/panes/${encodeURIComponent(paneId)}/find`, request);
  }

  async paneReveal(paneId, request) {
    return this.#search(`/api/link/panes/${encodeURIComponent(paneId)}/reveal`, request);
  }

  // A PC that does not name scroll_bottom has no such route: nothing is asked.
  async paneScrollToBottom(paneId) {
    if (!this.#features.has("scroll_bottom")) return { scroll: null };
    return this.#search(`/api/link/panes/${encodeURIComponent(paneId)}/scroll-bottom`, {});
  }

  // The `/` commands one of the PC's panes takes, which it builds from its
  // own files and snapshot. A PC that does not name commands has no such
  // route: nothing is asked, and null says so.
  async paneCommands(paneId) {
    await this.#ready();
    if (!this.#features.has("commands")) return null;
    return this.#request(`/api/link/panes/${encodeURIComponent(paneId)}/commands`, { timeoutMs: this.timeouts.read });
  }

  // The agents installed on the PC, for a PC that names `agents`; null from
  // an older one. Only names this hub's own table knows are kept.
  async installedAgents() {
    await this.#ready();
    if (!this.#features.has("agents")) return null;
    const answer = await this.#request("/api/link/agents", { timeoutMs: this.timeouts.read });
    return knownAgentNames(answer?.agents);
  }

  // A folder's earlier sessions of `agent` on the connected PC, held to the
  // ids the hub may type; null from a PC from before this (not asked).
  async agentSessions(agent, cwd) {
    await this.#ready();
    if (!this.#features.has("agent_sessions")) return null;
    const query = new URLSearchParams({ agent, cwd });
    const answer = await this.#request(`/api/link/agent-sessions?${query}`, { timeoutMs: this.timeouts.read });
    return cleanSessionList(agent, answer?.sessions);
  }

  // The PC's own update. A PC that does not name `update` has no such
  // routes: nothing is asked, and null says it is too old to be updated
  // from here. What comes back is held to the shape this hub shows.
  async updateCheck({ fresh = false } = {}) {
    await this.#ready();
    if (!this.#features.has("update")) return null;
    const answer = await this.#request(`/api/link/update${fresh ? "?fresh=1" : ""}`, { timeoutMs: 45_000 });
    // Herdr's part only from a PC that says it updates Herdr.
    return this.#features.has("herdr_update")
      ? { ...cleanCheck(answer), herdr: cleanHerdrCheck(answer?.herdr) }
      : cleanCheck(answer);
  }

  async updateStatus() {
    await this.#ready();
    if (!this.#features.has("update")) return null;
    return cleanRunStatus(await this.#request("/api/link/update/run", { timeoutMs: this.timeouts.read }));
  }

  async updateRun() {
    await this.#ready();
    if (!this.#features.has("update")) throw tooOld(this.address, "updating from here");
    return cleanRunStatus(await this.#request("/api/link/update/run", {
      method: "POST", timeoutMs: 60_000, codes: UPDATE_CODES,
    }));
  }

  // Herdr's own update on the PC, for a PC that names `herdr_update`.
  async herdrUpdateStatus() {
    await this.#ready();
    if (!this.#features.has("herdr_update")) return null;
    return cleanHerdrRunStatus(await this.#request("/api/link/update/herdr/run", { timeoutMs: this.timeouts.read }));
  }

  async herdrUpdateRun() {
    await this.#ready();
    if (!this.#features.has("herdr_update")) throw tooOld(this.address, "updating Herdr from here");
    return cleanHerdrRunStatus(await this.#request("/api/link/update/herdr/run", {
      method: "POST", timeoutMs: 60_000, codes: UPDATE_CODES,
    }));
  }

  async #search(path, request) {
    try {
      return await this.#request(path, { method: "POST", body: request, timeoutMs: this.timeouts.write, codes: FIND_CODES });
    } catch (error) {
      // A PC from before find went over the link has no such route.
      if (error.code === "not_found") throw tooOld(this.address, "searching its terminals");
      throw error;
    }
  }

  // Conversations. The connected PC reads its own transcripts (it has the
  // files, and for Codex the processes and screen that tell which is the
  // pane's); this hub only relays. What it says about a pane comes back as the
  // error this hub's own service would throw; a PC from before this has no
  // such routes and reads as one to update.
  async #conversation(path, { headers = {} } = {}) {
    await this.#ready();
    // Asked only of a PC that said it answers it, not guessed from a 404.
    if (!this.#features.has("conversation")) throw new ConversationUnavailable("linked_pc_old");
    const call = await this.#open(path, { headers, timeoutMs: this.timeouts.read });
    const { response } = call;
    const etag = response.headers.get("etag");
    if (response.status === 304) {
      await response.body?.cancel().catch(() => {});
      call.done();
      return { notModified: true, etag, body: null };
    }
    const text = await this.#readBody(call, response.ok ? MAX_RESPONSE_BYTES : MAX_ERROR_BYTES);
    let payload = null;
    try { payload = JSON.parse(text); } catch { /* handled below */ }
    if (!response.ok) {
      const refusal = conversationRefusal(response.status, payload?.error);
      if (refusal) throw refusal;
      if (response.status === 401 || response.status === 403) {
        throw linkError("link_unauthorized", `HerdRabbit at ${this.address} does not allow this PC. Add this PC to its allowed list there.`);
      }
      throw linkError("link_error", readable(payload?.error?.message) || `HerdRabbit at ${this.address} returned ${response.status}.`);
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      throw linkError("link_error", `HerdRabbit at ${this.address} sent an answer this hub cannot read.`);
    }
    return { notModified: false, etag, body: payload };
  }

  #unreadable() {
    return linkError("link_error", `HerdRabbit at ${this.address} sent an answer this hub cannot read.`);
  }

  // A page of turns, as this hub's own page read answers one: the page with
  // its version, or { notModified, version } for versions the browser holds.
  async conversationPage(paneId, { before, since, ifNoneMatch } = {}) {
    const query = new URLSearchParams();
    if (before !== undefined) query.set("before", before);
    if (since !== undefined) query.set("since", since);
    const tags = ifNoneMatchHeader(ifNoneMatch);
    const answer = await this.#conversation(
      `/api/link/panes/${encodeURIComponent(paneId)}/conversation${query.size > 0 ? `?${query}` : ""}`,
      { headers: tags ? { "if-none-match": tags } : {} },
    );
    if (answer.notModified) {
      const version = /^"(.*)"$/u.exec(answer.etag ?? "")?.[1];
      if (!VERSION.test(version ?? "")) throw this.#unreadable();
      return { notModified: true, version };
    }
    const page = answer.body;
    if (typeof page.version !== "string" || !VERSION.test(page.version) || !Array.isArray(page.turns)) throw this.#unreadable();
    return page;
  }

  async conversationToolOutput(paneId, toolId) {
    if (typeof toolId !== "string" || !TOOL_ID.test(toolId)) {
      throw new ConversationError(400, "invalid_tool_id", "That tool call id is not valid.");
    }
    const { body } = await this.#conversation(
      `/api/link/panes/${encodeURIComponent(paneId)}/conversation/tools/${encodeURIComponent(toolId)}`,
    );
    if (typeof body.output !== "string" || !Number.isSafeInteger(body.output_size)) throw this.#unreadable();
    return { id: toolId, output: body.output, output_size: body.output_size, truncated: body.truncated === true };
  }

  // A value that changes whenever the pane's conversation does: what this
  // hub's monitor polls instead of a file's stat.
  async conversationSignature(paneId) {
    const { body } = await this.#conversation(`/api/link/panes/${encodeURIComponent(paneId)}/conversation/signature`);
    if (typeof body.signature !== "string" || !VERSION.test(body.signature)) throw this.#unreadable();
    return body.signature;
  }

  // The version of the agent the pane runs, as the PC's own record says (an
  // OpenCode pane's session), or null: what the PC's screen is read against
  // for a prompt card. Anything that fails, a PC from before this included,
  // is none, and none is no card.
  async conversationAgentVersion(paneId) {
    try {
      const { body } = await this.#conversation(`/api/link/panes/${encodeURIComponent(paneId)}/agent-version`);
      return typeof body.version === "string" && body.version.length <= 64 ? body.version : null;
    } catch {
      return null;
    }
  }

  // The plan or question the pane's Claude waits on, { name, input } or null:
  // the whole words a prompt card shows. Anything that fails is none.
  async conversationPendingAsk(paneId) {
    try {
      const { body } = await this.#conversation(`/api/link/panes/${encodeURIComponent(paneId)}/pending-ask`);
      const ask = body.ask;
      if (!ask || typeof ask !== "object" || typeof ask.name !== "string" || ask.name.length > 64 ||
          !ask.input || typeof ask.input !== "object" || Array.isArray(ask.input)) return null;
      return { name: ask.name, input: ask.input };
    } catch {
      return null;
    }
  }

  async sendKeys(paneId, keys, { stop = false } = {}) {
    return this.#request(`/api/link/panes/${encodeURIComponent(paneId)}/keys`, {
      method: "POST", body: stop === true ? { keys, stop: true } : { keys }, timeoutMs: this.timeouts.write,
    });
  }

  async watchStatuses(paneIds, onStatus, onError) {
    const stop = await this.subscribe({
      url: `${this.address}/api/link/statuses`,
      paneIds,
      fetchImpl: this.fetchImpl,
      onStatus,
      onError,
    });
    this.stops.add(stop);
    return () => { this.stops.delete(stop); stop(); };
  }

  // Files. The connected PC answers these with its own local browser, so nothing here
  // needs to know how to read a disk -- only how to ask.
  //
  // `stream`: the body is a file, handed on as it arrives, so the clock stops
  // at the headers and the bytes are bounded by linkedFile instead. Otherwise
  // the body is JSON and is read here, whole and bounded, on the clock.
  async #fileRequest(path, { method = "GET", body, headers = {}, timeoutMs = this.timeouts.read, stream = false } = {}) {
    await this.#ready();
    const call = await this.#open(path, {
      method, body, headers, timeoutMs, duplex: body === undefined ? undefined : "half",
    });
    const { response } = call;
    if (!response.ok) {
      let payload = null;
      try { payload = JSON.parse(await this.#readBody(call, MAX_ERROR_BYTES)); } catch { /* keep the status */ }
      // The connected PC already decided what this is; passing its status through keeps
      // "no such folder" from arriving as a generic failure.
      const code = typeof payload?.error?.code === "string" && /^[a-z_]{1,64}$/u.test(payload.error.code)
        ? payload.error.code : "link_error";
      throw new FileAccessError(
        response.status,
        code,
        readable(payload?.error?.message) || `HerdRabbit at ${this.address} returned ${response.status}.`,
      );
    }
    if (stream) {
      call.done();
      return response;
    }
    const text = await this.#readBody(call, MAX_RESPONSE_BYTES);
    // A delete answers 204 with nothing at all.
    if (text === "") return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new FileAccessError(502, "link_error", `HerdRabbit at ${this.address} sent an answer this hub cannot read.`);
    }
  }

  async listDirectory(path, { prefix = "" } = {}) {
    const query = new URLSearchParams();
    if (path) query.set("path", path);
    if (prefix) query.set("prefix", prefix);
    return this.#fileRequest(`/api/link/browse?${query}`);
  }

  async directoryFingerprint(path) {
    const query = new URLSearchParams();
    if (path) query.set("path", path);
    const { fingerprint } = await this.#fileRequest(`/api/link/browse/fingerprint?${query}`);
    return fingerprint;
  }

  async home() {
    return (await this.listDirectory(null)).path;
  }

  // `root`: a page's folder (src/site-preview.mjs). That PC refuses a file
  // whose real path leaves it, as this one does for its own; a PC from before
  // that does not know the word, and its own protected paths still hold.
  async openFile(path, { rangeHeader = null, maxBytes = this.maxTransferBytes, root = null } = {}) {
    const response = await this.#fileRequest(
      `/api/link/browse/file?path=${encodeURIComponent(path)}${root ? `&root=${encodeURIComponent(root)}` : ""}`,
      { headers: rangeHeader ? { range: rangeHeader } : {}, stream: true },
    );
    const file = linkedFile(response, path, maxBytes, this.timeouts.fileIdle);
    // The same limit a file on this PC is held to, checked before any byte is passed on.
    if (file.size !== null && file.size > maxBytes) {
      file.stream.destroy();
      throw new FileAccessError(413, "file_too_large", "That file is too large to download here.");
    }
    return file;
  }

  async uploadsDirectory() {
    return (await this.#uploads()).directory;
  }

  async listUploads() {
    return (await this.#uploads()).files;
  }

  async #uploads() {
    return this.#fileRequest("/api/link/files");
  }

  async openUpload(name) {
    const response = await this.#fileRequest(`/api/link/files/${encodeURIComponent(name)}`, { stream: true });
    const file = linkedFile(response, name, this.maxTransferBytes, this.timeouts.fileIdle);
    if (file.size !== null && file.size > this.maxTransferBytes) {
      file.stream.destroy();
      throw new FileAccessError(413, "file_too_large", "That file is too large to download here.");
    }
    return file;
  }

  // The declared size travels with the body: the connected PC refuses an upload it
  // cannot size, the same way this hub refuses one from a browser.
  async saveUpload(name, source, { bytes } = {}) {
    const answer = await this.#fileRequest(`/api/link/files/${encodeURIComponent(name)}`, {
      method: "POST",
      body: Readable.toWeb(source),
      headers: { "content-type": "application/octet-stream", "content-length": String(bytes ?? 0) },
      timeoutMs: 120_000,
    });
    return answer.file;
  }

  async removeUpload(name) {
    await this.#fileRequest(`/api/link/files/${encodeURIComponent(name)}`, { method: "DELETE" });
  }

  // The SFTP browser held a connection open across a download ticket. HTTP has
  // nothing to hold, so these exist only to keep the caller uniform.
  hold() {}
  release() {}

  // Project and tab changes. The connected PC runs them through its own Herdr client,
  // so its validation is what decides -- this side only carries the request.
  // The new project's ids, as the PC names them; null from a PC that does not say.
  // A folder (`cwd`, absolute or ~-relative) reaches only a PC that opens
  // folders asked (`folders`); that PC expands and checks it itself.
  async createWorkspace(label, herdrSessionId, { cwd } = {}) {
    if (cwd !== undefined && !(await this.opensFolders())) throw tooOld(this.address, "opening a workspace in a chosen folder");
    const body = { label, ...(herdrSessionId === undefined ? {} : { herdrSessionId }), ...(cwd === undefined ? {} : { cwd }) };
    const answer = await this.#request("/api/link/workspaces", { method: "POST", body, timeoutMs: this.timeouts.write, folderErrors: true });
    return createdProject(answer?.workspace_id, answer?.tab_id, answer?.pane_id);
  }

  // Whether the PC opens a new workspace or tab in any folder it has
  // (`folders`). An older one takes a tab's folder only when it is that
  // workspace's own (for a resume), and none for a new workspace.
  async opensFolders() {
    await this.#ready();
    return this.#features.has("folders");
  }

  // Whether the PC names a new project's ids (`project_ids`): only then may
  // the hub start an agent in it, since it types only into a pane named.
  async namesNewProjects() {
    await this.#ready();
    return this.#features.has("project_ids");
  }

  // Git worktrees of a workspace on the PC (`worktrees`); an older PC says it
  // is too old (501). Names are checked here, and again there; Herdr's
  // refusals there come back with their codes.
  async listWorktrees(workspaceId) {
    await this.#worktreesSupported();
    const answer = await this.#request(`/api/link/workspaces/${encodeURIComponent(workspaceId)}/worktrees`, {
      codes: WORKTREE_REFUSAL_CODES,
    });
    // The PC's workspace ids are its scoped ones (session~workspace).
    return worktreeList(answer, { idOf: (id) => (typeof id === "string" && id.length <= 512 ? worktreeText(id) : null) });
  }

  async createWorktree(workspaceId, { branch, base, label } = {}) {
    await this.#worktreesSupported();
    const body = { branch: validateBranchName(branch), ...(base === undefined ? {} : { base: validateBaseRef(base) }), ...(label === undefined ? {} : { label: validation.validateWorkspaceLabel(label) }) };
    return this.#worktreeOpened(await this.#worktreeChange(workspaceId, "worktrees", body));
  }

  async openWorktree(workspaceId, { path, label } = {}) {
    await this.#worktreesSupported();
    const body = { path: validateWorktreePath(path), ...(label === undefined ? {} : { label: validation.validateWorkspaceLabel(label) }) };
    return this.#worktreeOpened(await this.#worktreeChange(workspaceId, "worktrees/open", body));
  }

  async removeWorktree(workspaceId, { force } = {}) {
    await this.#worktreesSupported();
    const answer = await this.#worktreeChange(workspaceId, "worktree/remove", { confirmed: true, force: validateForce(force) });
    return {
      workspace_id: typeof answer?.workspace_id === "string" ? answer.workspace_id : workspaceId,
      path: worktreeText(answer?.path),
      forced: answer?.forced === true,
    };
  }

  // A split tab's panes on the PC (`pane_layout`); an older PC says it cannot.
  // Ids go and come back as the PC names them.
  supportsPaneLayout() {
    return this.#features.has("pane_layout");
  }

  async #paneLayoutCall(paneId, action, body) {
    await this.#ready();
    if (!this.#features.has("pane_layout")) throw tooOld(this.address, "laying out split panes");
    return this.#request(`/api/link/panes/${encodeURIComponent(paneId)}/${action}`, {
      ...(body === undefined ? {} : { method: "POST", body, timeoutMs: PANE_LAYOUT_TIMEOUT_MS }), codes: PANE_LAYOUT_CODES, checked: true,
    });
  }

  paneLayout(paneId) { return this.#paneLayoutCall(paneId, "layout"); }
  splitPane(paneId, direction) { return this.#paneLayoutCall(paneId, "split", { direction }); }
  zoomPane(paneId) { return this.#paneLayoutCall(paneId, "zoom", {}); }
  // Only called once the page has asked (src/pane-routes.mjs).
  closePane(paneId) { return this.#paneLayoutCall(paneId, "close", { confirmed: true }); }
  movePaneOut(paneId) { return this.#paneLayoutCall(paneId, "move-out", {}); }
  movePaneSplit(paneId, targetPaneId, side) { return this.#paneLayoutCall(paneId, "move-split", { targetPaneId, side }); }
  swapPanes(paneId, targetPaneId) { return this.#paneLayoutCall(paneId, "swap", { targetPaneId }); }
  relocatePane(paneId, targetPaneId, side) { return this.#paneLayoutCall(paneId, "relocate", { targetPaneId, side }); }
  evenLayout(paneId) { return this.#paneLayoutCall(paneId, "even", {}); }

  async #worktreesSupported() {
    await this.#ready();
    if (!this.#features.has("worktrees")) throw tooOld(this.address, "Git worktrees");
  }

  #worktreeChange(workspaceId, action, body) {
    return this.#request(`/api/link/workspaces/${encodeURIComponent(workspaceId)}/${action}`, {
      method: "POST", body, timeoutMs: WORKTREE_WRITE_TIMEOUT_MS, codes: WORKTREE_REFUSAL_CODES,
    });
  }

  // The ids the PC names, and the checkout; null unless all three ids are there.
  #worktreeOpened(answer) {
    const made = createdProject(answer?.workspace_id, answer?.tab_id, answer?.pane_id);
    if (!made) return null;
    return { ...made, path: worktreeText(answer.path), branch: worktreeText(answer.branch), already_open: answer.already_open === true };
  }

  async renameWorkspace(workspaceId, label) {
    return this.#workspace(workspaceId, "rename", { label });
  }

  async closeWorkspace(workspaceId) {
    return this.#workspace(workspaceId, "close", {});
  }

  // The new tab's ids, as the PC names them; null from a PC that does not say.
  // A folder reaches a PC that lists its sessions (`agent_sessions`) when it
  // is the workspace's own, for a resume; any other only a PC that names
  // `folders` (the hub checks before asking).
  async createTab(workspaceId, { cwd } = {}) {
    const answer = await this.#workspace(workspaceId, "tabs", { cwd }, { folderErrors: true });
    return createdTab(answer?.tab_id, answer?.pane_id);
  }

  async moveWorkspace(workspaceId, insertIndex) {
    return this.#workspace(workspaceId, "move", { insertIndex });
  }

  async moveTab(tabId, insertIndex) {
    await this.#tab(tabId, "move", { insertIndex });
  }

  async moveTabToWorkspace(tabId, workspaceId, insertIndex) {
    const body = await this.#tab(tabId, "move", { workspaceId, insertIndex });
    return movedResult(body.moved, tabId);
  }

  async renameTab(tabId, label) {
    return this.#tab(tabId, "rename", { label });
  }

  async closeTab(tabId) {
    return this.#tab(tabId, "close", {});
  }

  async #tab(tabId, action, body) {
    return this.#request(`/api/link/tabs/${encodeURIComponent(tabId)}/${action}`, {
      method: "POST", body, timeoutMs: this.timeouts.write,
    });
  }

  async #workspace(workspaceId, action, body, options = {}) {
    return this.#request(`/api/link/workspaces/${encodeURIComponent(workspaceId)}/${action}`, {
      method: "POST", body, timeoutMs: this.timeouts.write, ...options,
    });
  }

  // AI CLI accounts on the connected PC, shaped like the local account manager so the
  // hub's routes do not care which machine they are talking to.
  aiAccounts() {
    const post = (path, body) => this.#request(`/api/link/ai-accounts${path}`, {
      method: "POST", body, timeoutMs: this.timeouts.write, accountErrors: true,
    });
    return {
      list: () => this.#request("/api/link/ai-accounts", { accountErrors: true }),
      // A CLI is started there to answer, so this waits longer than a read.
      readUsage: async (cli, { refresh = false } = {}) => {
        try {
          return await this.#request(`/api/link/ai-accounts/usage?cli=${encodeURIComponent(String(cli))}${refresh ? "&refresh=1" : ""}`,
            { timeoutMs: AI_USAGE_TIMEOUT_MS, accountErrors: true, codes: USAGE_CODES });
        } catch (error) {
          // a PC from before usage has no such route
          if (error.code === "not_found") throw tooOld(this.address, "reading AI usage");
          throw error;
        }
      },
      saveCurrent: (cli) => post("/current", { cli }),
      startLogin: (cli) => post("/logins", { cli }),
      finishLogin: (cli, loginId) => post(`/logins/${encodeURIComponent(loginId)}/finish`, { cli }),
      cancelLogin: (cli, loginId) => post(`/logins/${encodeURIComponent(loginId)}/cancel`, { cli }),
      switch: (cli, account, { confirmRunning = false } = {}) => post("/switch", { cli, account, confirmRunning }),
      remove: (cli, account) => post("/remove", { cli, account }),
    };
  }

  // Herdr's plugins on the connected PC, shaped like the local PluginManager.
  // A change only starts there and is followed by listing again, so no call
  // waits on a clone and build. What is sent is checked here first, and the
  // PC checks it again; what comes back is cleaned like this PC's own list.
  plugins() {
    const supported = async () => {
      await this.#ready();
      if (!this.#features.has("plugins")) throw tooOld(this.address, "managing plugins from here");
    };
    // Actions, panes, logs and linking came later than listing and changing.
    const extras = async (what) => {
      await supported();
      if (!this.#features.has("plugin_extras")) throw tooOld(this.address, what);
    };
    const post = (path, body, options = {}) => this.#request(`/api/link/plugins${path}`, {
      method: "POST", body, timeoutMs: PLUGIN_WRITE_TIMEOUT_MS, pluginErrors: true, ...options,
    });
    const pane = (paneId) => (typeof paneId === "string" && paneId ? { pane: paneId } : {});
    return {
      list: async () => {
        await supported();
        return cleanPluginState(await this.#request("/api/link/plugins", { timeoutMs: PLUGIN_READ_TIMEOUT_MS, pluginErrors: true }));
      },
      start: async (action, { plugin, source, ref, path, enabled } = {}) => {
        await supported();
        if (action === "install") {
          const spec = validatePluginSource(source).spec;
          return cleanPluginState(await post("/install", { source: spec, ref: validatePluginRef(ref) }));
        }
        if (action === "link") {
          await extras("linking a plugin folder from here");
          if (!isFolderRequest(path)) throw invalidFolder();
          return cleanPluginState(await post("/link", { path, enabled: enabled !== false }, { folderErrors: true }));
        }
        if (action === "unlink") await extras("unlinking a plugin from here");
        else if (!["enable", "disable", "update", "uninstall"].includes(action)) throw new HttpError(404, "not_found", "Not found");
        return cleanPluginState(await post(`/${encodeURIComponent(validatePluginId(plugin))}/${action}`, {}));
      },
      invoke: async (plugin, action, { paneId = null } = {}) => {
        await extras("running plugin actions from here");
        const answer = await post(`/${encodeURIComponent(validatePluginId(plugin))}/run`, { action: validatePluginActionId(action), ...pane(paneId) });
        const id = validatePluginActionId(action);
        return { action: { id, title: cleanText(answer?.action?.title, 100) ?? id }, log: cleanPluginLog(answer?.log) };
      },
      openPane: async (plugin, entrypoint, { paneId = null } = {}) => {
        await extras("opening plugin panes from here");
        const answer = await post(`/${encodeURIComponent(validatePluginId(plugin))}/open`, { entrypoint: validatePluginPaneId(entrypoint), ...pane(paneId) });
        const id = validatePluginPaneId(entrypoint);
        return { pane: { id, title: cleanText(answer?.pane?.title, 100) ?? id }, ...cleanOpenedPane(answer) };
      },
      logs: async (plugin, { limit } = {}) => {
        await extras("reading plugin logs from here");
        const query = new URLSearchParams({ limit: String(validateLogLimit(limit)) });
        const answer = await this.#request(`/api/link/plugins/${encodeURIComponent(validatePluginId(plugin))}/logs?${query}`, {
          timeoutMs: PLUGIN_READ_TIMEOUT_MS, pluginErrors: true,
        });
        return { logs: cleanPluginLogs(answer?.logs) };
      },
    };
  }

  // Herdr's own settings on the connected PC, shaped like the local
  // HerdrSettings (src/herdr-settings.mjs). What is sent is checked here
  // first and again there; what comes back is cleaned like this PC's own.
  herdrSettings() {
    const supported = async () => {
      await this.#ready();
      if (!this.#features.has("herdr_settings")) throw tooOld(this.address, "changing Herdr's settings from here");
    };
    const call = async (path, options = {}) => {
      await supported();
      return this.#request(`/api/link/herdr${path}`, { timeoutMs: HERDR_SETTINGS_TIMEOUT_MS, settingsErrors: true, ...options });
    };
    return {
      state: async () => cleanHerdrSettings(await call("/settings")),
      setChannel: async (channel) => cleanHerdrSettings(await call("/channel", { method: "POST", body: { channel: validateChannel(channel) } })),
      integration: async (action, name) => cleanHerdrSettings(await call(
        `/integrations/${validateIntegrationName(name)}/${validateIntegrationAction(action)}`, { method: "POST", body: {} })),
      readConfig: async () => cleanConfigFile(await call("/config")),
      defaultConfig: async () => cleanDefaultConfig(await call("/config/default")),
      checkConfig: async (text) => cleanConfigCheck(await call("/config/check", { method: "POST", body: { text: validateConfigText(text) } })),
      saveConfig: async (text, version) => cleanConfigFile(await call("/config", {
        method: "PUT", body: { text: validateConfigText(text), version: validateConfigVersion(version) },
      })),
    };
  }

  close() {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
    for (const stop of this.stops) stop();
    this.stops.clear();
    for (const pty of this.ptys) pty.kill();
  }
}
