/** One frame of the `chat` events on the live stream, as the browser received it. */
export type ChatFrameListener = (raw: string) => void;

/**
 * Fan-out of the `chat` events of the shared live stream (`/api/stream`). The stream is opened once for the whole
 * panel; the chat subscribes here, so it costs the panel no second connection (the relay counts connections as open
 * tabs) and no event is read twice.
 */
export interface ChatBus {
  publish(raw: string): void;
  subscribe(listener: ChatFrameListener): () => void;
}

export function createChatBus(): ChatBus {
  const listeners = new Set<ChatFrameListener>();
  return {
    publish(raw) {
      for (const listener of listeners) listener(raw);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
