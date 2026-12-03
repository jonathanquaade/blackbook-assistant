import { parseQueue, type QueueState } from "./review-queue";

/** The slice of Web Storage the queue needs. Tests pass a shared fake to simulate two tabs. */
export interface QueueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * The Review queue held in localStorage, shared by every tab of the browser. Each tab keeps one of these.
 *
 * Every write starts from the LATEST stored value (a second tab may have saved a decision since this tab last
 * looked), applies the change, and persists only when the change returned something new: a page load that retires
 * nothing returns its input and writes nothing, so it can never put a tab's older copy over another tab's decision
 * (Devin 4753198028). Memory is only the fallback when storage cannot be read or written (private mode, quota); after a failed write it stays authoritative until a write succeeds.
 */
export function createQueueStore(getStorage: () => QueueStorage | null, key: string) {
  let memory: string | null = null;
  /** Set when a write to storage failed: memory then holds the only copy of the newest queue, so it wins until a write lands. */
  let memoryAuthoritative = false;
  const listeners = new Set<() => void>();
  const stored = (): string | null => {
    try {
      return getStorage()?.getItem(key) ?? "";
    } catch {
      return null; // storage unavailable
    }
  };
  /** The current raw value: storage when it can be read, otherwise what this tab wrote. */
  const raw = (): string => (memoryAuthoritative && memory !== null ? memory : (stored() ?? memory ?? ""));
  const notify = () => listeners.forEach((listener) => listener());
  return {
    raw,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Tells subscribers the stored value may have changed (another tab wrote it). */
    notify,
    peek: (): QueueState => parseQueue(raw()),
    update(change: (current: QueueState) => QueueState) {
      const current = parseQueue(raw());
      const next = change(current);
      if (next === current) return;
      const text = JSON.stringify(next);
      memory = text;
      try {
        getStorage()?.setItem(key, text);
        memoryAuthoritative = false;
      } catch {
        // Storage unavailable or full: this tab's copy is the only one, so reads must not fall back to the older stored value.
        memoryAuthoritative = true;
      }
      notify();
    },
  };
}
