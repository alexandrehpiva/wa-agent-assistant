/** One frame of the `chat` events on the live stream, as the browser received it. */
export type ChatFrameListener = (raw: string) => void;

/**
 * Fan-out of the `chat` events of the shared live stream (`/api/stream`). The stream is opened once for the whole
 * panel; the chat subscribes here, so it costs the panel no second connection (the relay counts connections as open
 * tabs) and no event is read twice. The bus also carries the two signals between the chat and the stream's owner: the
 * stream came back after a break, and the chat asks for it to be opened again.
 */
export interface ChatBus {
  publish(raw: string): void;
  subscribe(listener: ChatFrameListener): () => void;
  /** The stream was cut and is open again: the frames in between may not all have reached the browser. */
  publishResumed(): void;
  onResumed(listener: () => void): () => void;
  /**
   * The chat found it missed something the stream cannot say (a hole in the live text) and asks for the stream to be
   * opened again from the last event read, which makes the assistant send the text of the running turn.
   */
  requestReopen(): void;
  onReopenRequest(listener: () => void): () => void;
}

export function createChatBus(): ChatBus {
  const listeners = new Set<ChatFrameListener>();
  const resumed = new Set<() => void>();
  const reopen = new Set<() => void>();
  const subscription = <T>(set: Set<T>, listener: T) => {
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };
  return {
    publish(raw) {
      for (const listener of listeners) listener(raw);
    },
    subscribe: (listener) => subscription(listeners, listener),
    publishResumed() {
      for (const listener of resumed) listener();
    },
    onResumed: (listener) => subscription(resumed, listener),
    requestReopen() {
      for (const listener of reopen) listener();
    },
    onReopenRequest: (listener) => subscription(reopen, listener),
  };
}
