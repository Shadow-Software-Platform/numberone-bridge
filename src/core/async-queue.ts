/**
 * Non-blocking FIFO asynchronous serialization queue.
 *
 * Guarantees strict linearizability for event-sourced append/hash-chain operations
 * without ever blocking the Node.js event loop or holding synchronous OS spin-locks.
 */
export class AsyncWriteQueue {
  private tail: Promise<void> = Promise.resolve();
  private pendingCount = 0;

  public get depth(): number {
    return this.pendingCount;
  }

  public enqueue<T>(task: () => Promise<T>): Promise<T> {
    this.pendingCount++;
    const resultPromise = this.tail.then(
      () => task(),
      () => task()
    );

    this.tail = resultPromise.then(
      () => {
        this.pendingCount--;
      },
      () => {
        this.pendingCount--;
      }
    );

    return resultPromise;
  }

  public async drain(): Promise<void> {
    await this.tail;
  }
}
