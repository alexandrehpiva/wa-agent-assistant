import { useEffect, useRef, useSyncExternalStore } from "react";
import type { Toast, ToastStore } from "../data/toasts.js";
import { t } from "../i18n/pt-BR.js";
import { useToastRoom } from "./toast-room.js";

/** While the owner hovers or focuses a notice its countdown stops, so one with an action does not vanish under the pointer. */
function ToastItem({ toast, store }: { toast: Toast; store: ToastStore }) {
  const box = useRef<HTMLDivElement>(null);
  const { id } = toast;

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const hold = () => store.hold(id);
    const release = () => store.release(id);
    element.addEventListener("mouseenter", hold);
    element.addEventListener("mouseleave", release);
    element.addEventListener("focusin", hold);
    element.addEventListener("focusout", release);
    return () => {
      element.removeEventListener("mouseenter", hold);
      element.removeEventListener("mouseleave", release);
      element.removeEventListener("focusin", hold);
      element.removeEventListener("focusout", release);
    };
  }, [store, id]);

  return (
    <div
      ref={box}
      className="toast"
      data-tone={toast.tone}
      role={toast.tone === "error" ? "alert" : undefined}
    >
      <span className="toast-text">{toast.text}</span>
      {toast.action ? (
        <button
          type="button"
          className="btn btn-quiet"
          onClick={() => {
            const run = toast.action?.run;
            store.dismiss(id);
            run?.();
          }}
        >
          {toast.action.label}
        </button>
      ) : null}
      <button
        type="button"
        className="btn btn-quiet toast-close"
        aria-label={t.organization.toast.dismiss}
        onClick={() => store.dismiss(id)}
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}

/** The short messages, announced politely to screen readers as they appear. */
export function ToastRegion({ store }: { store: ToastStore }) {
  const toasts = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const region = useRef<HTMLDivElement>(null);
  useToastRoom(region, toasts.length);
  return (
    <div ref={region} className="toast-region" role="status" aria-label={t.organization.toast.regionLabel}>
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} store={store} />
      ))}
    </div>
  );
}
