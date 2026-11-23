import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { RoomClient, type TokenStore } from "../roomClient";
import {
  effectiveTimeLimitMs,
  formatSeconds,
  hasRunConfig,
  parseTimeLimitSeconds,
  readRunConfig,
  readRunConfigChange,
  readRunOptions,
  runSettingChoices,
  runSettingsSummary,
} from "../runSettings";

const DEFAULTS = { cppStandard: "17", buildMode: "release", pythonImpl: "cpython" } as const;

test("the room's settings and the server's choices are read defensively", () => {
  assert.deepEqual(readRunConfig(undefined), DEFAULTS);
  // From a server that has the C++ standard but not yet the build mode.
  assert.deepEqual(readRunConfig({ cppStandard: "23" }), { ...DEFAULTS, cppStandard: "23" });
  assert.deepEqual(readRunConfig({ cppStandard: "11" as never, buildMode: "fast" as never }), DEFAULTS);
  assert.deepEqual(readRunConfig({ cppStandard: "20", buildMode: "debug", pythonImpl: "pypy" }), {
    cppStandard: "20",
    buildMode: "debug",
    pythonImpl: "pypy",
  });

  assert.equal(readRunOptions(undefined), null);
  assert.equal(readRunOptions(["17"]), null);
  assert.deepEqual(readRunOptions({}), { cppStandards: [], debugBuild: false, pypy: false });
  assert.deepEqual(readRunOptions({ cppStandards: ["17", 20, "20", "26"], debugBuild: true, pypy: true }), {
    cppStandards: ["17", "20"],
    debugBuild: true,
    pypy: true,
  });
});

test("a change can be passed to the command instead of picked", () => {
  assert.deepEqual(readRunConfigChange({ cppStandard: "20" }), { cppStandard: "20" });
  assert.deepEqual(readRunConfigChange({ buildMode: "debug", other: 1 }), { buildMode: "debug" });
  assert.deepEqual(readRunConfigChange({ pythonImpl: "pypy" }), { pythonImpl: "pypy" });
  // What VS Code passes from a menu or a tree item is not a change.
  for (const value of [undefined, "20", ["20"], {}, { cppStandard: "98" }, { buildMode: "fast" }, { label: "x" }]) {
    assert.equal(readRunConfigChange(value), null, JSON.stringify(value));
  }

  assert.equal(hasRunConfig({ ...DEFAULTS, cppStandard: "20" }, { cppStandard: "20" }), true);
  assert.equal(hasRunConfig({ ...DEFAULTS, cppStandard: "20" }, { cppStandard: "23" }), false);
  assert.equal(hasRunConfig({ ...DEFAULTS, buildMode: "debug" }, { cppStandard: "17", buildMode: "debug" }), true);
  // A server without settings runs as the defaults.
  assert.equal(hasRunConfig(undefined, { cppStandard: "17", buildMode: "release" }), true);
});

test("the picker offers each value the server allows, marking the current one", () => {
  const all = { cppStandards: ["17", "20", "23"] as Array<"17" | "20" | "23">, debugBuild: true, pypy: true };
  const choices = runSettingChoices({ ...DEFAULTS, cppStandard: "20", buildMode: "debug" }, all);

  assert.deepEqual(
    choices.map((choice) => [choice.group, choice.label, choice.current, choice.change]),
    [
      ["C++ standard", "C++17", false, { cppStandard: "17" }],
      ["C++ standard", "C++20", true, { cppStandard: "20" }],
      ["C++ standard", "C++23", false, { cppStandard: "23" }],
      ["C and C++ build", "Release", false, { buildMode: "release" }],
      ["C and C++ build", "Debug", true, { buildMode: "debug" }],
      ["Python", "CPython", true, { pythonImpl: "cpython" }],
      ["Python", "PyPy", false, { pythonImpl: "pypy" }],
    ]
  );
  assert.equal(runSettingsSummary({ ...DEFAULTS, cppStandard: "20", buildMode: "debug" }), "C++20 · debug");
  assert.equal(runSettingsSummary({ ...DEFAULTS, pythonImpl: "pypy" }), "C++17 · release · PyPy");

  // Without the sanitizers or PyPy there is no debug build or PyPy to choose...
  const without = { ...all, debugBuild: false, pypy: false };

  assert.deepEqual(
    runSettingChoices(DEFAULTS, without).map((choice) => choice.label),
    ["C++17", "C++20", "C++23"]
  );
  // ...but a room that came with them can go back to Release and CPython.
  assert.deepEqual(
    runSettingChoices({ ...DEFAULTS, buildMode: "debug", pythonImpl: "pypy" }, without)
      .filter((choice) => choice.group !== "C++ standard")
      .map((choice) => [choice.label, choice.current]),
    [
      ["Release", false],
      ["CPython", false],
    ]
  );
});

test("the time limit: shown as the server uses it, typed in seconds, picked as one more setting", () => {
  const range = { defaultMs: 3000, minMs: 1000, maxMs: 10_000 };
  const options = { cppStandards: ["17" as const], debugBuild: false, pypy: false, timeLimit: range };

  assert.deepEqual(readRunOptions({ timeLimit: range })?.timeLimit, range);
  assert.equal(readRunOptions({ timeLimit: { defaultMs: 1, minMs: 2, maxMs: 3 } })?.timeLimit, undefined);
  assert.equal(readRunConfig({ timeLimitMs: 2500 }).timeLimitMs, 2500);
  assert.deepEqual(readRunConfigChange({ timeLimitMs: 2000 }), { timeLimitMs: 2000 });
  assert.equal(readRunConfigChange({ timeLimitMs: 2.5 }), null);

  assert.equal(effectiveTimeLimitMs(DEFAULTS, null), null);
  assert.equal(effectiveTimeLimitMs(DEFAULTS, options), 3000);
  assert.equal(effectiveTimeLimitMs({ ...DEFAULTS, timeLimitMs: 99_000 }, options), 10_000);
  assert.equal(runSettingsSummary(DEFAULTS, options), "C++17 · release · 3 s");
  assert.equal(
    runSettingsSummary({ ...DEFAULTS, buildMode: "debug", timeLimitMs: 2000 }, options),
    "C++17 · debug · 2 s"
  );
  assert.equal(formatSeconds(2500), "2.5");

  assert.deepEqual(parseTimeLimitSeconds("2,5", range), { ok: true, ms: 2500 });
  assert.equal(parseTimeLimitSeconds("0.2", range).ok, false);
  assert.equal(parseTimeLimitSeconds("", range).ok, false);

  // The server's default is not stored, so asking for it matches a room without one.
  assert.equal(hasRunConfig(DEFAULTS, { timeLimitMs: 3000 }, options), true);
  assert.equal(hasRunConfig({ ...DEFAULTS, timeLimitMs: 2000 }, { timeLimitMs: 2000 }, options), true);
  assert.equal(hasRunConfig(DEFAULTS, { timeLimitMs: 2000 }, options), false);

  const timeLimit = runSettingChoices(DEFAULTS, options).filter((choice) => choice.group === "Time limit");

  assert.deepEqual(
    timeLimit.map((choice) => [choice.label, choice.asksTimeLimit, choice.change]),
    [["3 s", true, undefined]]
  );
});

// --- against the real server -------------------------------------------------------

const repoRoot = path.join(__dirname, "..", "..", "..");
const serverModule = path.join(repoRoot, "backend", "dist", "server.js");
const options = {
  skip: fs.existsSync(serverModule) ? false : "build the backend first (npm run build -w backend)",
};
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "icpc-ext-run-settings-test-"));

process.env.ICPC_DATA_DIR = dataDir;

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const tokens: TokenStore = (() => {
  const saved = new Map<string, string>();

  return {
    getToken: (identity) => saved.get(`${identity.roomId}|${identity.userName}`),
    saveToken: (identity, token) => void saved.set(`${identity.roomId}|${identity.userName}`, token),
    forgetToken: (identity) => void saved.delete(`${identity.roomId}|${identity.userName}`),
  };
})();

test("the client learns the server's choices and changes the room's settings", options, async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createIcpcServer } = require(serverModule) as {
    createIcpcServer: (options: Record<string, unknown>) => {
      listen(port?: number, host?: string): Promise<number>;
      close(): Promise<void>;
    };
  };
  const server = createIcpcServer({ frontendDir: null, log: () => {}, heartbeatMs: 0 });
  const serverUrl = `http://127.0.0.1:${await server.listen(0, "127.0.0.1")}`;
  const roomId = ((await (await fetch(`${serverUrl}/rooms`, { method: "POST" })).json()) as { roomId: string })
    .roomId;
  const alice = new RoomClient({ tokens, capabilities: ["run_config"], requestTimeoutMs: 3000 });
  const bob = new RoomClient({ tokens, capabilities: ["run_config"], requestTimeoutMs: 3000 });
  // A client from before run settings: the server tells it nothing about them.
  const older = new RoomClient({ tokens, requestTimeoutMs: 3000 });

  try {
    await alice.connect({ serverUrl, roomId, userName: "Alice" });
    await bob.connect({ serverUrl, roomId, userName: "Bob" });
    await older.connect({ serverUrl, roomId, userName: "Old" });

    assert.equal(alice.can("run_config"), true);
    assert.deepEqual(alice.runOptions?.cppStandards, ["17", "20", "23"]);
    assert.equal(typeof alice.runOptions?.debugBuild, "boolean");
    assert.equal(typeof alice.runOptions?.pypy, "boolean");
    assert.equal(alice.runOptions?.timeLimit?.minMs, 1000);
    assert.equal(older.runOptions, null);
    assert.deepEqual(alice.state?.runConfig, DEFAULTS);

    const toCpp20 = { type: "update_run_config", config: { cppStandard: "20" } } as const;

    await assert.rejects(
      bob.request(toCpp20, (state) => hasRunConfig(state.runConfig, toCpp20.config)),
      /Only controller can change the run settings/
    );
    await assert.rejects(
      alice.request({ type: "update_run_config", config: { cppStandard: "14" as never } }, () => false),
      /The C\+\+ standard can be C\+\+17, C\+\+20 or C\+\+23\./
    );

    await alice.request(toCpp20, (state) => hasRunConfig(state.runConfig, toCpp20.config));

    const shorter = { type: "update_run_config", config: { timeLimitMs: 2000 } } as const;

    await alice.request(shorter, (state) => state.runConfig?.timeLimitMs === 2000);

    for (const client of [bob, older]) {
      await client.whenReady();

      for (let waited = 0; client.state?.runConfig?.cppStandard !== "20" && waited < 3000; waited += 20) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      assert.equal(client.state?.runConfig?.cppStandard, "20");
    }
  } finally {
    for (const client of [alice, bob, older]) client.disconnect();
    await server.close();
  }
});
