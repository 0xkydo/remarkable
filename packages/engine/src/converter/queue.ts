/**
 * Small bounded queue for CPU-heavy conversion work. Printing a page in
 * Chromium is CPU bound, so more than a couple of parallel conversions makes
 * every one of them slower; the queue also keeps a burst of sends from opening
 * a context per document at once.
 */
export class BoundedQueue {
  readonly #limit: number;
  #running = 0;
  #queue: { task: () => Promise<unknown>; resolve: (value: unknown) => void; reject: (error: unknown) => void }[] = [];
  #completed = 0;
  #failed = 0;
  #closed = false;

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error(`queue limit must be a positive integer, got ${limit}`);
    this.#limit = limit;
  }

  get limit(): number {
    return this.#limit;
  }

  stats(): { queued: number; running: number; completed: number; failed: number } {
    return { queued: this.#queue.length, running: this.#running, completed: this.#completed, failed: this.#failed };
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("conversion queue is closed"));
    return new Promise<T>((resolve, reject) => {
      this.#queue.push({ task: task as () => Promise<unknown>, resolve: resolve as (value: unknown) => void, reject });
      this.#drain();
    });
  }

  /** Wait for everything currently queued to finish (used by tests and shutdown). */
  async idle(): Promise<void> {
    while (this.#running > 0 || this.#queue.length > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
  }

  close(): void {
    this.#closed = true;
    for (const entry of this.#queue.splice(0)) entry.reject(new Error("conversion queue is closed"));
  }

  #drain(): void {
    while (this.#running < this.#limit && this.#queue.length > 0) {
      const entry = this.#queue.shift()!;
      this.#running += 1;
      const settle = (apply: () => void): void => {
        this.#running -= 1;
        apply();
        this.#drain();
      };
      void entry.task().then(
        (value) => settle(() => { this.#completed += 1; entry.resolve(value); }),
        (error: unknown) => settle(() => { this.#failed += 1; entry.reject(error); }),
      );
    }
  }
}
