// A small HTTP server on this computer that receives problems from the
// Competitive Companion browser extension. No `vscode` import: this is
// tested with plain Node.
//
// Companion POSTs each problem as JSON to http://localhost:<port>/, once for
// every port in its list, and gives up on a port after 500 ms by default. So
// this answers as soon as the body is read and checked, and the import
// itself, which asks questions in VS Code, happens afterwards.
import * as http from "http";
import { parseCompanionProblem, type CompanionProblem } from "./companion";

/**
 * In Companion's own list of ports, so it works without setting anything up
 * there. Of that list it is the port least likely to be taken: it belongs to
 * Hightail, a stand-alone tester that is no longer developed, while 27121,
 * 1327 and 10042 belong to VS Code extensions that may run next to this one.
 */
export const COMPANION_DEFAULT_PORT = 4244;
export const COMPANION_MAX_BODY_BYTES = 1024 * 1024;

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type CompanionListenerOptions = {
  /** 0 picks any free port (for tests). */
  port: number;
  /** Defaults to 127.0.0.1, so only programs on this computer can connect. */
  host?: string;
  maxBodyBytes?: number;
  onProblem: (problem: CompanionProblem) => void;
  /**
   * A POST of JSON, so most likely from Companion, was refused. `reason` is
   * a sentence for the user.
   */
  onRefused?: (reason: string) => void;
};

export type CompanionListener = {
  /** The port actually listened on. */
  readonly port: number;
  close(): Promise<void>;
};

/** The host name a request was addressed to, without the port. */
function hostName(header: string | undefined): string {
  if (!header) return "";

  const host = header.trim().toLowerCase();

  return host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
}

function isJson(contentType: string | undefined): boolean {
  return (contentType || "").split(";")[0].trim().toLowerCase() === "application/json";
}

function handle(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  options: CompanionListenerOptions
): void {
  const reply = (status: number, text: string, headers: http.OutgoingHttpHeaders = {}) => {
    response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...headers });
    response.end(`${text}\n`);
  };
  const refuse = (status: number, text: string, headers?: http.OutgoingHttpHeaders) => {
    // Nothing more is read from a refused request.
    request.resume();
    reply(status, text, headers);
  };

  // Any web page could ask the browser to send something here. Browser
  // extensions send no web page as their origin, and a page that reaches
  // this port by pointing its own domain at 127.0.0.1 still names that
  // domain as the host.
  const origin = request.headers.origin;

  if (!LOOPBACK_NAMES.has(hostName(request.headers.host)) || (origin && /^https?:/i.test(origin))) {
    refuse(403, "Only programs on this computer, such as Competitive Companion, can send problems here.");
    return;
  }

  if (request.method !== "POST") {
    refuse(405, "ICPC Live receives problems from Competitive Companion here, sent with POST.", {
      Allow: "POST",
    });
    return;
  }

  if ((request.url || "/").split("?")[0] !== "/") {
    refuse(404, "Problems are sent to /.");
    return;
  }

  if (!isJson(request.headers["content-type"])) {
    refuse(415, "Problems are sent as JSON (Content-Type: application/json).");
    return;
  }

  const limit = options.maxBodyBytes ?? COMPANION_MAX_BODY_BYTES;
  const chunks: Buffer[] = [];
  let size = 0;

  // The whole body is read even when it is too large, and only kept up to
  // the limit, so the sender gets the answer instead of a broken connection.
  request.on("data", (chunk: Buffer) => {
    size += chunk.length;

    if (size <= limit) chunks.push(chunk);
  });

  request.on("end", () => {
    const failed = (status: number, reason: string) => {
      reply(status, reason);
      notify(() => options.onRefused?.(reason));
    };

    if (size > limit) {
      failed(413, `The problem is larger than ${formatBytes(limit)}.`);
      return;
    }

    let data: unknown;

    try {
      data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      failed(400, "The data is not valid JSON.");
      return;
    }

    const parsed = parseCompanionProblem(data);

    if (!parsed.ok) {
      failed(400, parsed.error);
      return;
    }

    reply(200, "Received.");
    notify(() => options.onProblem(parsed.problem));
  });
}

/** Run a listener's callback; its failure is not the sender's problem. */
function notify(callback: () => void): void {
  try {
    callback();
  } catch (error) {
    console.error("[ICPC Live] handling a Competitive Companion problem failed", error);
  }
}

function formatBytes(bytes: number): string {
  const mb = 1024 * 1024;

  return bytes % mb === 0 ? `${bytes / mb} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

/**
 * Listen for Competitive Companion. Rejects with the system's error (for
 * example `code: "EADDRINUSE"`) when the port cannot be used.
 */
export function startCompanionListener(options: CompanionListenerOptions): Promise<CompanionListener> {
  const server = http.createServer((request, response) => {
    try {
      handle(request, response, options);
    } catch (error) {
      console.error("[ICPC Live] Competitive Companion request failed", error);

      if (!response.headersSent) response.writeHead(500).end();
    }
  });

  // A request that never finishes must not keep a connection open for long.
  server.headersTimeout = 5000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 1000;

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host ?? "127.0.0.1", () => {
      server.off("error", reject);
      server.on("error", (error) => {
        console.error("[ICPC Live] Competitive Companion listener failed", error);
      });

      const address = server.address();

      resolve({
        port: typeof address === "object" && address ? address.port : options.port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
