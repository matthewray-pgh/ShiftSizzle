// A − n + control for small whole numbers (people needed, shifts a week).
// `label` names what is being counted, e.g. "People needed for Opening".
export const Stepper = ({ value, onChange, min = 0, max = 99, label, size = 'md', decreaseLabel, increaseLabel }) => (
  <div className={`setup-stepper setup-stepper--${size}`} role="group" aria-label={label}>
    <button
      type="button"
      className="setup-stepper__button"
      aria-label={decreaseLabel ?? `Fewer — ${label}`}
      onClick={() => onChange(Math.max(min, value - 1))}
      disabled={value <= min}
    >
      <i className="fas fa-minus" aria-hidden="true" />
    </button>
    <output className="setup-stepper__value" aria-live="polite">{value}</output>
    <button
      type="button"
      className="setup-stepper__button"
      aria-label={increaseLabel ?? `More — ${label}`}
      onClick={() => onChange(Math.min(max, value + 1))}
      disabled={value >= max}
    >
      <i className="fas fa-plus" aria-hidden="true" />
    </button>
  </div>
);
