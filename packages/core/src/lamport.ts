/** Lamport logical clock. Event order never depends on wall-clock time (risk R10). */
export class LamportClock {
  #value: bigint;

  constructor(initial: bigint | number = 0n) {
    this.#value = BigInt(initial);
  }

  get value(): bigint {
    return this.#value;
  }

  /** Advance for a local event and return the new time. */
  tick(): bigint {
    this.#value += 1n;
    return this.#value;
  }

  /** Merge a remote timestamp: max(local, remote) + 1. */
  observe(remote: bigint | number): bigint {
    const r = BigInt(remote);
    this.#value = (r > this.#value ? r : this.#value) + 1n;
    return this.#value;
  }
}
