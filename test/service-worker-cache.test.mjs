import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

const workerSource = await readFile(
  new URL("../public/sw.js", import.meta.url),
  "utf8",
);

function loadFetchHandler({ cachedBody = "cached", networkBody = "network" } = {}) {
  const listeners = new Map();
  let storedBody = cachedBody;
  const self = {
    location: { origin: "https://herd-rabbit.test" },
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    skipWaiting() {},
  };
  const caches = {
    async match() {
      return new Response(storedBody);
    },
    async open() {
      return {
        async put(_request, response) {
          storedBody = await response.text();
        },
      };
    },
  };
  const fetch = async () => new Response(networkBody);

  vm.runInNewContext(workerSource, {
    Boolean,
    Promise,
    Response,
    URL,
    caches,
    fetch,
    self,
  });
  return {
    fetchHandler: listeners.get("fetch"),
    storedBody: () => storedBody,
  };
}

test("serves the latest application asset instead of a stale cached copy", async () => {
  const { fetchHandler } = loadFetchHandler();
  let responsePromise;
  fetchHandler({
    request: new Request("https://herd-rabbit.test/app.js?v=1.4.7"),
    respondWith(value) {
      responsePromise = value;
    },
  });

  const response = await responsePromise;
  assert.equal(await response.text(), "network");
});

test("stores the latest application asset for the next offline launch", async () => {
  const { fetchHandler, storedBody } = loadFetchHandler();
  let responsePromise;
  fetchHandler({
    request: new Request("https://herd-rabbit.test/app.js?v=1.4.7"),
    respondWith(value) {
      responsePromise = value;
    },
  });

  await responsePromise;
  assert.equal(storedBody(), "network");
});

// Opened offline right after an install or update, the page loads only what
// the worker cached at install: a module some page script imports but the
// shell leaves out fails the whole import graph.
test("the app shell holds every module the page's scripts import", async () => {
  const { readdir } = await import("node:fs/promises");
  const { posix } = await import("node:path");
  const root = new URL("../public/", import.meta.url);
  const shell = new Set([...workerSource.matchAll(/"(\/[^"?]+)(?:\?[^"]*)?"/gu)].map((match) => match[1]));
  const missing = [];
  async function walk(folder) {
    for (const entry of await readdir(new URL(folder, root), { withFileTypes: true })) {
      const path = `${folder}${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "vendor") await walk(`${path}/`);
      } else if (/\.m?js$/u.test(entry.name) && path !== "sw.js") {
        const source = await readFile(new URL(path, root), "utf8");
        for (const match of source.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+"(\.{1,2}\/[^"?]+)/gmu)) {
          const target = `/${posix.normalize(posix.join(posix.dirname(path), match[1]))}`;
          if (!shell.has(target)) missing.push(`${target} (imported by /${path})`);
        }
      }
    }
  }
  await walk("");
  assert.deepEqual(missing, []);
});
