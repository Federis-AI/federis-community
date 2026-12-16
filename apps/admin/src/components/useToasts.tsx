import { useCallback, useState } from "react";
import { createPortal } from "react-dom";

export type ToastKind = "success" | "error" | "info";

type Toast = { id: string; type: ToastKind; text: string };

const TOAST_MS = 4000;

/** Short messages shown top right for a few seconds; render `toastHost` once in the page. */
export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const dismiss = useCallback((id: string) => setToasts((current) => current.filter((toast) => toast.id !== id)), []);
  const showToast = useCallback(
    (text: string, type: ToastKind = "success") => {
      const id = crypto.randomUUID();
      setToasts((current) => [...current, { id, type, text }]);
      setTimeout(() => dismiss(id), TOAST_MS);
    },
    [dismiss]
  );
  const toastHost =
    typeof document === "undefined"
      ? null
      : createPortal(
          <div className="toast-container">
            {toasts.map((toast) => (
              <div key={toast.id} className={`toast toast--${toast.type}`} role={toast.type === "error" ? "alert" : "status"}>
                <span className="toast__content">{toast.text}</span>
                <button type="button" className="toast__close" aria-label="Dismiss" onClick={() => dismiss(toast.id)}>
                  ✕
                </button>
              </div>
            ))}
          </div>,
          document.body
        );
  return { showToast, toastHost };
}
