/**
 * Bounds one call by `timeoutMs` and a run's AbortSignal. The inference
 * port takes no signal, so an expired call is abandoned here (each adapter
 * still ends it at its own transport timeout).
 */
export const boundedCall = async <T>(
  run: () => Promise<T> | T,
  timeoutMs: number,
  signal: AbortSignal
): Promise<T> => {
  if (signal.aborted) throw new Error("the run was aborted");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new CallTimeoutError(timeoutMs)),
          timeoutMs
        );
        onAbort = () => reject(new Error("the run was aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      })
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
};

export class CallTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`timed out after ${timeoutMs} ms`);
    this.name = "CallTimeoutError";
  }
}
