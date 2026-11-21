// Runs one C++ program through the real HTTP and WebSocket path of a running
// ICPC Live server, the way the web app does: create a room, join it, create
// a.cpp, type its input, run it, and check the result. No dependencies: Node
// 22 has fetch and WebSocket built in.
//
//   node .github/scripts/sandbox-smoke.mjs http://127.0.0.1:3001 [--expect-sandbox]
//
// --expect-sandbox also requires the CPU time and memory figures, which only
// the sandbox measures. Exits non-zero with the reason on any failure.

const TIMEOUT_MS = 90_000;
const USER_NAME = "smoke-test";
const SOURCE = `#include <iostream>
int main() { long long a, b; std::cin >> a >> b; std::cout << a + b << "\\n"; }
`;

function log(message) {
  console.log(`sandbox-smoke: ${message}`);
}

function fail(message) {
  console.error(`sandbox-smoke: FAILED: ${message}`);

  // Also as an annotation, so the reason shows on the pull request page.
  if (process.env.GITHUB_ACTIONS === "true") {
    const escaped = message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

    console.log(`::error title=Sandbox smoke test::${escaped}`);
  }

  process.exit(1);
}

function parseArguments(args) {
  const expectSandbox = args.includes("--expect-sandbox");
  const unknown = args.filter((arg) => arg.startsWith("--") && arg !== "--expect-sandbox");
  const positional = args.filter((arg) => !arg.startsWith("--"));

  if (unknown.length > 0 || positional.length !== 1) {
    console.error("Usage: node .github/scripts/sandbox-smoke.mjs <server URL> [--expect-sandbox]");
    process.exit(2);
  }

  let baseUrl;

  try {
    baseUrl = new URL(positional[0]);
  } catch {
    fail(`"${positional[0]}" is not a URL`);
  }

  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    fail(`"${positional[0]}" is not an http or https URL`);
  }

  return { baseUrl, expectSandbox };
}

async function createRoom(baseUrl) {
  const response = await fetch(new URL("/rooms", baseUrl), { method: "POST" });
  const text = await response.text();

  if (response.status !== 201) {
    throw new Error(`POST /rooms answered ${response.status}: ${text}`);
  }

  return JSON.parse(text).roomId;
}

/** The same address the web app connects to: `/ws` on the same host. */
function socketUrl(baseUrl) {
  const url = new URL("/ws", baseUrl);

  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url;
}

/**
 * A WebSocket whose messages are awaited in order. An error message from the
 * server, or the connection closing, fails whatever is being waited for.
 */
function openConnection(url) {
  const socket = new WebSocket(url);
  const messages = [];
  let cursor = 0;
  let closed = null;
  let notify = () => {};

  socket.addEventListener("message", (event) => {
    messages.push(JSON.parse(String(event.data)));
    notify();
  });
  socket.addEventListener("close", (event) => {
    closed = new Error(`the server closed the WebSocket (code ${event.code})`);
    notify();
  });

  const opened = new Promise((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener(
      "error",
      () => reject(new Error(`could not open a WebSocket to ${url}`)),
      { once: true }
    );
  });

  function next(predicate, description) {
    return new Promise((resolve, reject) => {
      const settle = (settler, value) => {
        notify = () => {};
        settler(value);
      };
      const check = () => {
        while (cursor < messages.length) {
          const message = messages[cursor++];

          if (message.type === "error") {
            settle(
              reject,
              new Error(`the server refused while waiting for ${description}: ${message.message}`)
            );
            return;
          }

          if (predicate(message)) {
            settle(resolve, message);
            return;
          }
        }

        if (closed) settle(reject, new Error(`${closed.message} while waiting for ${description}`));
      };

      notify = check;
      check();
    });
  }

  return {
    opened,
    next,
    send: (message) => socket.send(JSON.stringify(message)),
    close: () => socket.close(),
  };
}

function describeUsage(result) {
  const parts = [`status ${result.status}`];

  if (typeof result.cpuTimeMs === "number") parts.push(`CPU ${result.cpuTimeMs} ms`);
  if (typeof result.wallTimeMs === "number") parts.push(`wall ${result.wallTimeMs} ms`);
  if (typeof result.memoryKb === "number") {
    parts.push(`memory ${(result.memoryKb / 1024).toFixed(1)} MB`);
  }

  return parts.join(", ");
}

async function main() {
  const { baseUrl, expectSandbox } = parseArguments(process.argv.slice(2));
  const timer = setTimeout(
    () => fail(`no final result within ${TIMEOUT_MS / 1000} s`),
    TIMEOUT_MS
  );

  let roomId;

  try {
    roomId = await createRoom(baseUrl);
  } catch (error) {
    const reason = error.cause?.code || error.cause?.message || error.message;

    fail(`could not create a room on ${baseUrl.origin}: ${reason}`);
  }

  log(`created room ${roomId}`);

  const connection = openConnection(socketUrl(baseUrl));

  await connection.opened;
  connection.send({ type: "join_room", roomId, userName: USER_NAME });

  const session = await connection.next((message) => message.type === "session", "the session");

  log(`joined as ${session.userName}`);

  // The first member of a room holds control, so it may create and run.
  connection.send({ type: "create_file", path: "a.cpp", content: SOURCE });
  await connection.next(
    (message) =>
      message.type === "room_state" && message.files.some((file) => file.path === "a.cpp"),
    "a.cpp to appear in the room"
  );
  connection.send({ type: "update_console_input", consoleInput: "2 3\n" });
  connection.send({ type: "run_code", stdinMode: "console", activeFilePath: "a.cpp" });
  log("running a.cpp with input 2 3");

  // Progress messages ("queued", "running") come first.
  const result = await connection.next(
    (message) =>
      message.type === "run_result" && message.status !== "queued" && message.status !== "running",
    "the run's result"
  );

  if (result.status !== "ok") {
    fail(`the run ended with status "${result.status}", expected "ok". Output:\n${result.output}`);
  }

  if (result.stdout.trim() !== "5") {
    fail(`the program printed ${JSON.stringify(result.stdout)}, expected "5". Output:\n${result.output}`);
  }

  if (expectSandbox) {
    for (const field of ["cpuTimeMs", "memoryKb"]) {
      if (typeof result[field] !== "number") {
        fail(
          `the result has no ${field} (got ${JSON.stringify(result[field])}); the sandbox ` +
            `reports CPU time and memory for every run. Output:\n${result.output}`
        );
      }
    }
  }

  log(`OK: a.cpp printed 5 (${describeUsage(result)})`);

  connection.send({ type: "leave_room" });
  connection.close();
  clearTimeout(timer);
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
