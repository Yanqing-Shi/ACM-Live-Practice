/**
 * Loaded before every JavaScript program (`node --import`). Codeforces'
 * "JavaScript" option runs programs in a bare V8 shell, where input comes
 * from readline() and output goes through print() and write(). Node has
 * none of these, so they are defined here, next to everything Node offers:
 * programs written for Codeforces' "Node.js" option run unchanged.
 *
 * They behave as in V8's shell (d8, V8 4.8 on Codeforces), with no help that
 * the judge does not give:
 * - readline() reads one line, as d8 does with fgets: it never waits for
 *   more input than that line. It returns undefined at the end of input and
 *   drops a line's "\r\n" or "\n".
 * - print() writes its arguments and a line break, then flushes.
 * - write() writes without a line break and without flushing: its text waits
 *   in standard output's 4 KiB buffer until a print(), until the buffer is
 *   full, or until the program ends. In an interactive problem the
 *   interactor sees nothing of it before then, as on Codeforces.
 */
export const JS_PRELUDE = `import fs from "node:fs";

let text = "";
let position = 0;
let ended = false;
const chunk = Buffer.alloc(1 << 16);
const decoder = new TextDecoder();
const pause = new Int32Array(new SharedArrayBuffer(4));

function readMore() {
  for (;;) {
    let count;
    try {
      count = fs.readSync(0, chunk, 0, chunk.length, null);
    } catch (error) {
      if (error.code === "EAGAIN") {
        Atomics.wait(pause, 0, 0, 5);
        continue;
      }
      if (error.code !== "EOF") throw error;
      count = 0;
    }
    const decoded = count === 0 ? decoder.decode() : decoder.decode(chunk.subarray(0, count), { stream: true });
    text = text.slice(position) + decoded;
    position = 0;
    if (count === 0) ended = true;
    return count > 0;
  }
}

function withoutCarriageReturn(line) {
  return line.endsWith("\\r") ? line.slice(0, -1) : line;
}

globalThis.readline = function readline() {
  for (;;) {
    const newline = text.indexOf("\\n", position);
    if (newline >= 0) {
      const line = text.slice(position, newline);
      position = newline + 1;
      return withoutCarriageReturn(line);
    }
    if (ended || !readMore()) {
      if (position >= text.length) return undefined;
      const line = text.slice(position);
      position = text.length;
      return withoutCarriageReturn(line);
    }
  }
};

// Standard output's buffer, as the C library keeps it for a pipe or a file.
const BUFFER_SIZE = 4096;
let buffered = "";

// Written before returning, waiting while the pipe is full, like fflush.
function writeOut(text) {
  const bytes = Buffer.from(text);
  let offset = 0;
  while (offset < bytes.length) {
    try {
      offset += fs.writeSync(1, bytes, offset, bytes.length - offset);
    } catch (error) {
      if (error.code !== "EAGAIN") throw error;
      Atomics.wait(pause, 0, 0, 5);
    }
  }
}

const joined = (values) => values.map(String).join(" ");

globalThis.print = (...values) => {
  const text = buffered + joined(values) + "\\n";
  buffered = "";
  writeOut(text);
};

globalThis.write = (...values) => {
  buffered += joined(values);
  if (buffered.length < BUFFER_SIZE) return;
  const text = buffered;
  buffered = "";
  writeOut(text);
};

// The C library empties the buffer when a program ends, also after an
// uncaught exception, but not when the program is killed.
process.on("exit", () => {
  if (!buffered) return;
  const text = buffered;
  buffered = "";
  try {
    writeOut(text);
  } catch {
    // Nobody reads any more, such as an interactor that already ended.
  }
});
`;

/** The prelude as a module URL for `node --import`: nothing to install or mount. */
export const JS_PRELUDE_URL = `data:text/javascript,${encodeURIComponent(JS_PRELUDE)}`;
