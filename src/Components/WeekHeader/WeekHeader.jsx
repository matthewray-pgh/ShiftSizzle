import "./WeekHeader.scss";

// The week label ("Dec 21–27") between previous/next arrows, with an optional
// status line underneath ("Draft · only managers see it").
export const WeekHeader = ({
  label,
  status,
  onPrevious,
  onNext,
  previousDisabled = false,
  nextDisabled = false,
  previousLabel = "Previous week",
  nextLabel = "Next week",
  className = "",
}) => (
  <div className={`ss-week-header ${className}`.trim()}>
    <button
      type="button"
      className="ss-week-header__arrow"
      aria-label={previousLabel}
      onClick={onPrevious}
      disabled={previousDisabled || !onPrevious}
    >
      <i className="fas fa-chevron-left" aria-hidden="true"></i>
    </button>
    <div className="ss-week-header__copy" aria-live="polite">
      <span className="ss-week-header__label">{label}</span>
      {status && <span className="ss-week-header__status">{status}</span>}
    </div>
    <button
      type="button"
      className="ss-week-header__arrow"
      aria-label={nextLabel}
      onClick={onNext}
      disabled={nextDisabled || !onNext}
    >
      <i className="fas fa-chevron-right" aria-hidden="true"></i>
    </button>
  </div>
);
