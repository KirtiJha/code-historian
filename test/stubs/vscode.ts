/**
 * Minimal `vscode` stub for unit tests.
 *
 * Only enough surface for modules that transitively import `vscode` at load
 * time (e.g. the logger) to be importable in a plain Node/Vitest environment.
 */

export class Disposable {
  dispose(): void {
    /* no-op */
  }
}

export class EventEmitter<T = unknown> {
  event = (_listener: (e: T) => void): Disposable => new Disposable();
  fire(_data?: T): void {
    /* no-op */
  }
  dispose(): void {
    /* no-op */
  }
}

export const window = {
  createOutputChannel: () => ({
    appendLine: () => {
      /* no-op */
    },
    show: () => {
      /* no-op */
    },
    clear: () => {
      /* no-op */
    },
  }),
};

export const workspace = {
  getConfiguration: () => ({
    get: (_key: string, def?: unknown) => def,
  }),
};

export const version = 'test';
