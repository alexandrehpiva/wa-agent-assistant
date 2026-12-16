/** Short messages that stay for a few seconds, may offer one action, and pause while the owner is reading them. */

export type ToastTone = "info" | "error";

export interface ToastAction {
  label: string;
  /** Runs once; the toast is dismissed first. */
  run: () => void;
}

export interface Toast {
  id: number;
  text: string;
  tone: ToastTone;
  action: ToastAction | null;
  /** Seconds before it goes away on its own. */
  seconds: number;
}

export interface ToastInput {
  text: string;
  tone?: ToastTone;
  action?: ToastAction;
  seconds: number;
}

export interface ToastStore {
  push(input: ToastInput): number;
  dismiss(id: number): void;
  /** Stops the countdown while the owner hovers or focuses the toast. */
  hold(id: number): void;
  /** Starts the countdown again from the full time. */
  release(id: number): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly Toast[];
}

const MS = 1000;
/** More than this on screen at once would cover the page: the oldest goes first. */
const MAX_VISIBLE = 3;

export function createToastStore(): ToastStore {
  let items: readonly Toast[] = [];
  let nextId = 1;
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  function stop(id: number) {
    const timer = timers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(id);
  }

  function dismiss(id: number) {
    stop(id);
    if (!items.some((toast) => toast.id === id)) return;
    items = items.filter((toast) => toast.id !== id);
    emit();
  }

  function start(toast: Toast) {
    stop(toast.id);
    timers.set(
      toast.id,
      setTimeout(() => dismiss(toast.id), toast.seconds * MS),
    );
  }

  return {
    push({ text, tone = "info", action, seconds }) {
      const toast: Toast = { id: nextId, text, tone, action: action ?? null, seconds };
      nextId += 1;
      items = [...items, toast];
      start(toast);
      for (const old of items.slice(0, Math.max(0, items.length - MAX_VISIBLE))) stop(old.id);
      items = items.slice(-MAX_VISIBLE);
      emit();
      return toast.id;
    },
    dismiss,
    hold: stop,
    release(id) {
      const toast = items.find((candidate) => candidate.id === id);
      if (toast) start(toast);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => items,
  };
}
