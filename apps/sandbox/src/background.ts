/** Scaled timers that all stop together, so that closing the sandbox never waits for a slow scenario. */
export class Background {
  readonly #timeScale: number;
  readonly #timers = new Set<NodeJS.Timeout>();
  #closed = false;

  constructor(timeScale: number) {
    this.#timeScale = timeScale;
  }

  scaled(ms: number): number {
    return ms * this.#timeScale;
  }

  later(ms: number, run: () => void): void {
    if (this.#closed) return;
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      run();
    }, this.scaled(ms));
    this.#timers.add(timer);
  }

  /** Never settles once the sandbox closes. Its connection is destroyed by then, so nobody is waiting. */
  pause(ms: number): Promise<void> {
    if (ms === 0) return Promise.resolve();
    return new Promise((resolve) => this.later(ms, resolve));
  }

  close(): void {
    this.#closed = true;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
  }
}
