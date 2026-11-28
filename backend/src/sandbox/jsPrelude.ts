/**
 * Loaded before every JavaScript program (`node --import`). Codeforces'
 * "JavaScript" option runs programs in a bare V8 shell, where input comes
 * from readline() and output goes through print() and write(). Node has
 * none of these, so they are defined here, next to everything Node offers:
 * programs written for Codeforces' "Node.js" option run unchanged.
 *
 * readline() reads standard input a chunk at a time, never further than the
 * line it returns needs, so it works in interactive problems, where the
 * next line only arrives after the program answered. It returns undefined
 * at the end of input, like V8's shell, and drops a line's "\r\n" or "\n".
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

const joined = (values) => values.map(String).join(" ");
globalThis.print = (...values) => void process.stdout.write(joined(values) + "\\n");
globalThis.write = (...values) => void process.stdout.write(joined(values));
`;

/** The prelude as a module URL for `node --import`: nothing to install or mount. */
export const JS_PRELUDE_URL = `data:text/javascript,${encodeURIComponent(JS_PRELUDE)}`;
