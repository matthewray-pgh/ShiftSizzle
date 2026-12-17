import "./ToggleChip.scss";

// A tap-to-toggle chip. On: orange border, light orange fill and a tick.
// Off: grey dashed border.
export const ToggleChip = ({ pressed, onChange, children, disabled = false, className = "" }) => (
  <button
    type="button"
    aria-pressed={pressed}
    disabled={disabled}
    className={`ss-chip ${pressed ? "is-on" : ""} ${className}`.replace(/\s+/g, " ").trim()}
    onClick={() => onChange(!pressed)}
  >
    {pressed && <span className="ss-chip__tick" aria-hidden="true">✓</span>}
    <span className="ss-chip__label">{children}</span>
  </button>
);
