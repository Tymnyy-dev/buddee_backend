/** Anything the pool can create and later release. */
export interface Closable {
  close(): void;
}

/**
 * Sessions of one service connection, one per driver ID. Keeps the most
 * recently used ones and runs the commands of each driver strictly in order,
 * so a slow command of one driver never delays the others.
 */
export class SessionPool<S extends Closable> {
  private readonly sessions = new Map<string, S>();
  private readonly lanes = new Map<string, Promise<void>>();

  constructor(
    private readonly create: (id: string) => S,
    private readonly limit = 1000,
    private readonly onEvict: (id: string) => void = () => {},
  ) {}

  /** Returns the driver's session, creating it and evicting the oldest. */
  get(id: string) {
    let session = this.sessions.get(id);
    if (session) {
      // Повторная вставка двигает сессию в конец порядка обхода.
      this.sessions.delete(id);
    } else {
      session = this.create(id);
    }
    this.sessions.set(id, session);
    while (this.sessions.size > this.limit) {
      const [oldest, evicted] = this.sessions.entries().next().value!;
      this.sessions.delete(oldest);
      this.lanes.delete(oldest);
      evicted.close();
      this.onEvict(oldest);
    }
    return session;
  }

  /** Runs a task after the driver's previous ones. The task must not throw. */
  run(id: string, task: () => Promise<void>) {
    const previous = this.lanes.get(id) ?? Promise.resolve();
    const next = previous.then(task);
    this.lanes.set(id, next);
    void next.finally(() => {
      if (this.lanes.get(id) === next) {
        this.lanes.delete(id);
      }
    });
    return next;
  }

  /** Number of live sessions. */
  get size() {
    return this.sessions.size;
  }

  /** Closes every session when the connection ends. */
  closeAll() {
    for (const session of this.sessions.values()) {
      session.close();
    }
    this.sessions.clear();
    this.lanes.clear();
  }
}
