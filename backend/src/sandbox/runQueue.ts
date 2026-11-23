export class RunQueueFullError extends Error {
  constructor() {
    super("The server is busy running other programs. Try again in a moment.");
    this.name = "RunQueueFullError";
  }
}

export class RunQueueTimeoutError extends Error {
  constructor() {
    super("Timed out waiting for a free runner. Try again in a moment.");
    this.name = "RunQueueTimeoutError";
  }
}

/** The caller's signal fired: it left the queue, or never joined it. */
export class RunQueueAbortedError extends Error {
  constructor() {
    super("Stopped while waiting for a free runner.");
    this.name = "RunQueueAbortedError";
  }
}

export type AcquireOptions = {
  /**
   * False to wait as long as it takes. For a job that held a slot and gave it
   * up between two steps so a waiting room could go first: it must not fail
   * for having been polite.
   */
  timeout?: boolean;
  /**
   * Leave the queue when this fires: the wait ends with RunQueueAbortedError
   * and no slot is taken. Once the slot is granted, the signal no longer
   * matters here.
   */
  signal?: AbortSignal;
};

export type RunQueue = {
  /**
   * Wait for a free slot. `onQueued` is called once, with the 1-based queue
   * position, only when the caller actually has to wait. The returned function
   * frees the slot and must be called exactly once.
   */
  acquire: (
    onQueued?: (position: number) => void,
    options?: AcquireOptions
  ) => Promise<() => void>;
  readonly active: number;
  readonly waiting: number;
};

/** Caps how many programs run at once across all rooms, first come first served. */
export function createRunQueue(options: {
  maxConcurrent: number;
  queueMax: number;
  queueTimeoutMs: number;
}): RunQueue {
  let active = 0;
  const waiters: Array<{
    start: (release: () => void) => void;
    timer?: ReturnType<typeof setTimeout>;
  }> = [];

  function createRelease(): () => void {
    let released = false;

    return () => {
      if (released) return;

      released = true;

      const next = waiters.shift();

      if (next) {
        // The slot passes straight to the next waiter; `active` is unchanged.
        clearTimeout(next.timer);
        next.start(createRelease());
        return;
      }

      active -= 1;
    };
  }

  return {
    get active() {
      return active;
    },
    get waiting() {
      return waiters.length;
    },
    acquire(onQueued, { timeout = true, signal } = {}) {
      if (signal?.aborted) {
        return Promise.reject(new RunQueueAbortedError());
      }

      if (active < options.maxConcurrent) {
        active += 1;
        return Promise.resolve(createRelease());
      }

      if (waiters.length >= options.queueMax) {
        return Promise.reject(new RunQueueFullError());
      }

      return new Promise((resolve, reject) => {
        const leave = (error: Error): void => {
          const index = waiters.indexOf(waiter);

          if (index < 0) return;

          waiters.splice(index, 1);
          clearTimeout(waiter.timer);
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        };
        const onAbort = (): void => leave(new RunQueueAbortedError());
        const waiter: (typeof waiters)[number] = {
          start: (release) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(release);
          },
        };

        if (timeout) {
          waiter.timer = setTimeout(() => leave(new RunQueueTimeoutError()), options.queueTimeoutMs);
        }

        signal?.addEventListener("abort", onAbort, { once: true });
        waiters.push(waiter);
        onQueued?.(waiters.length);
      });
    },
  };
}
