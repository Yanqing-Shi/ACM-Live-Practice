import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import type { CompanionProblem } from "../companion";
import {
  COMPANION_MAX_BODY_BYTES,
  startCompanionListener,
  type CompanionListener,
} from "../companionListener";
import { castleDefense } from "./companionSample";

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };

/** One HTTP request to the listener, with full control over the headers. */
function send(
  port: number,
  options: { method?: string; path?: string; headers?: http.OutgoingHttpHeaders; body?: string | Buffer }
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "POST",
        path: options.path ?? "/",
        headers: { Host: `localhost:${port}`, ...options.headers },
      },
      (response) => {
        const chunks: Buffer[] = [];

        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        );
      }
    );

    request.on("error", reject);
    request.end(options.body);
  });
}

/** What Companion sends: JSON with its content type, from an extension. */
function postProblem(port: number, data: unknown, headers: http.OutgoingHttpHeaders = {}): Promise<Reply> {
  return send(port, {
    headers: {
      "Content-Type": "application/json",
      Origin: "chrome-extension://cjnmckjndlpiamhfimnnjmnckgghkjbl",
      ...headers,
    },
    body: JSON.stringify(data),
  });
}

async function withListener(
  callback: (context: {
    port: number;
    listener: CompanionListener;
    problems: CompanionProblem[];
    refusals: string[];
  }) => Promise<void>
): Promise<void> {
  const problems: CompanionProblem[] = [];
  const refusals: string[] = [];
  const listener = await startCompanionListener({
    port: 0,
    onProblem: (problem) => problems.push(problem),
    onRefused: (reason) => refusals.push(reason),
  });

  try {
    await callback({ port: listener.port, listener, problems, refusals });
  } finally {
    await listener.close();
  }
}

test("accepts a problem from Competitive Companion and hands it on", async () => {
  await withListener(async ({ port, problems, refusals }) => {
    assert.ok(port > 0);

    const reply = await postProblem(port, castleDefense);

    assert.equal(reply.status, 200, reply.body);
    assert.equal(problems.length, 1);
    assert.equal(problems[0].name, "G. Castle Defense");
    assert.equal(problems[0].tests.length, 3);
    assert.deepEqual(refusals, []);

    // A charset parameter, and a request with no origin (a local program).
    const plain = await send(port, {
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(castleDefense),
    });

    assert.equal(plain.status, 200, plain.body);
    assert.equal(problems.length, 2);
  });
});

test("refuses anything but a POST", async () => {
  await withListener(async ({ port, problems, refusals }) => {
    for (const method of ["GET", "PUT", "OPTIONS"]) {
      const reply = await send(port, { method, headers: { "Content-Type": "application/json" } });

      assert.equal(reply.status, 405, method);
      assert.equal(reply.headers.allow, "POST");
    }

    assert.equal((await send(port, { path: "/upload", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 404);
    assert.equal(problems.length, 0);
    assert.deepEqual(refusals, []);
  });
});

test("refuses a body over the limit", async () => {
  await withListener(async ({ port, problems, refusals }) => {
    const padding = "x".repeat(COMPANION_MAX_BODY_BYTES);
    const reply = await postProblem(port, { ...castleDefense, group: padding });

    assert.equal(reply.status, 413);
    assert.match(reply.body, /larger than 1 MB/);
    assert.equal(problems.length, 0);
    assert.deepEqual(refusals, ["The problem is larger than 1 MB."]);

    // Just under the limit is fine.
    const fits = { ...castleDefense, group: "" };
    const room = COMPANION_MAX_BODY_BYTES - Buffer.byteLength(JSON.stringify(fits));

    assert.equal((await postProblem(port, { ...fits, group: "x".repeat(room) })).status, 200);
    assert.equal(problems.length, 1);
  });
});

test("refuses data that is not JSON or not a problem", async () => {
  await withListener(async ({ port, problems, refusals }) => {
    const asText = await send(port, {
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify(castleDefense),
    });

    assert.equal(asText.status, 415);
    assert.equal((await send(port, { body: JSON.stringify(castleDefense) })).status, 415);
    // CHelper's own format, which Companion sends to another port.
    assert.equal(
      (await send(port, { headers: { "Content-Type": "text/plain" }, body: `json\n${JSON.stringify(castleDefense)}` })).status,
      415
    );
    // Refusals of things that were never Companion's are not reported.
    assert.deepEqual(refusals, []);

    const broken = await send(port, { headers: { "Content-Type": "application/json" }, body: "{\"name\": " });

    assert.equal(broken.status, 400);
    assert.match(broken.body, /not valid JSON/);

    const noTests = await postProblem(port, { ...castleDefense, tests: undefined });

    assert.equal(noTests.status, 400);
    assert.match(noTests.body, /without its sample tests/);
    assert.equal(problems.length, 0);
    assert.deepEqual(refusals, ["The data is not valid JSON.", "“G. Castle Defense” came without its sample tests."]);
  });
});

test("refuses requests from web pages", async () => {
  await withListener(async ({ port, problems }) => {
    // A page on another site, sending through the user's browser.
    assert.equal((await postProblem(port, castleDefense, { Origin: "https://example.com" })).status, 403);
    // A page that pointed its own domain at 127.0.0.1 (DNS rebinding).
    assert.equal((await postProblem(port, castleDefense, { Host: `example.com:${port}` })).status, 403);
    assert.equal(problems.length, 0);

    for (const host of [`127.0.0.1:${port}`, `[::1]:${port}`, "LOCALHOST"]) {
      assert.equal((await postProblem(port, castleDefense, { Host: host })).status, 200, host);
    }
  });
});

test("reports a port in use, and frees the port when closed", async () => {
  const first = await startCompanionListener({ port: 0, onProblem: () => undefined });
  const port = first.port;

  await assert.rejects(
    startCompanionListener({ port, onProblem: () => undefined }),
    (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE"
  );

  await first.close();

  const again = await startCompanionListener({ port, onProblem: () => undefined });

  assert.equal(again.port, port);
  await again.close();
});
