import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";

import "./BottomSheet.scss";

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

// A panel that slides up from the bottom over a dimmed page. Closes on the
// ✕ button, on Escape and on a tap outside the panel. While open, Tab stays
// inside the panel, and focus goes back where it was when the panel closes.
export const BottomSheet = ({ open, onClose, title, subtitle, children, footer, className = "" }) => {
  const titleId = useId();
  const subtitleId = useId();
  const panelRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;

    const previouslyFocused = document.activeElement;
    const panel = panelRef.current;
    const first = panel?.querySelector(FOCUSABLE);
    (first ?? panel)?.focus();

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onCloseRef.current?.();
        return;
      }
      if (event.key !== "Tab" || !panel) return;
      const focusable = [...panel.querySelectorAll(FOCUSABLE)];
      if (focusable.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const firstItem = focusable[0];
      const lastItem = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === firstItem || document.activeElement === panel)) {
        event.preventDefault();
        lastItem.focus();
      } else if (!event.shiftKey && document.activeElement === lastItem) {
        event.preventDefault();
        firstItem.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previouslyFocused && typeof previouslyFocused.focus === "function") {
        previouslyFocused.focus();
      }
    };
  }, [open]);

  if (!open) return null;

  return createPortal(
    <div
      className="ss-sheet__backdrop"
      data-testid="bottom-sheet-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose?.();
      }}
    >
      <div
        ref={panelRef}
        className={`ss-sheet ${className}`.trim()}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={subtitle ? subtitleId : undefined}
        tabIndex={-1}
      >
        <header className="ss-sheet__header">
          <div className="ss-sheet__heading">
            <h2 className="ss-sheet__title" id={titleId}>{title}</h2>
            {subtitle && <p className="ss-sheet__subtitle" id={subtitleId}>{subtitle}</p>}
          </div>
          <button type="button" className="ss-sheet__close" aria-label="Close" onClick={() => onClose?.()}>
            <i className="fas fa-xmark" aria-hidden="true"></i>
          </button>
        </header>
        <div className="ss-sheet__body">{children}</div>
        {footer && <footer className="ss-sheet__footer">{footer}</footer>}
      </div>
    </div>,
    document.body
  );
};
