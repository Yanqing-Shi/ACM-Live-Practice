import assert from "node:assert/strict";
import test from "node:test";
import { fetchServerCapabilities, type GetLike } from "../serverFeatures";

function replying(body: unknown, ok = true): GetLike & { urls: string[] } {
  const urls: string[] = [];
  const fetch: GetLike = async (input) => {
    urls.push(input);
    return { ok, json: async () => body };
  };

  return Object.assign(fetch, { urls });
}

test("a server's features are read from GET /health before joining", async () => {
  const fetch = replying({ message: "running", caps: ["handoff", "roles", 7] });

  assert.deepEqual(await fetchServerCapabilities("https://icpc.example/", fetch), ["handoff", "roles"]);
  assert.deepEqual(fetch.urls, ["https://icpc.example/health"]);

  // An address typed with ws:// is asked over http.
  const ws = replying({ caps: ["roles"] });

  await fetchServerCapabilities("ws://127.0.0.1:3001", ws);
  assert.deepEqual(ws.urls, ["http://127.0.0.1:3001/health"]);
});

test("a server that says nothing, fails, or cannot be reached offers nothing optional", async () => {
  assert.deepEqual(await fetchServerCapabilities("http://old", replying({ message: "running" })), []);
  assert.deepEqual(await fetchServerCapabilities("http://down", replying({ caps: ["roles"] }, false)), []);
  assert.deepEqual(
    await fetchServerCapabilities("http://gone", async () => {
      throw new Error("ECONNREFUSED");
    }),
    []
  );
  assert.deepEqual(await fetchServerCapabilities("not a url", replying({ caps: ["roles"] })), []);
});
