/** Bound a response wait, not the underlying shared read. A coalesced chain scan may
 * still finish and warm its cache for the next request; it must never look like an empty feed. */
export async function withReadDeadline<T>(read: Promise<T>, milliseconds = 12_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(
          new Error("Live token data is taking too long. Please retry shortly."),
          { status: 503, expose: true },
        )), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
