import { useId } from "react";

import "./Card.scss";

// A white, rounded card on the grey page. `title` adds the grey heading band
// the design uses ("Needs you now", "Schedule setup"); rows or any content go
// in `children`. `flush` drops the inner padding so ListRows run edge to edge.
export const Card = ({ title, action, children, flush = false, className = "", as: Tag = "section", ...rest }) => {
  const headingId = useId();

  return (
    <Tag
      className={`ss-card ${flush ? "ss-card--flush" : ""} ${className}`.replace(/\s+/g, " ").trim()}
      aria-labelledby={title ? headingId : undefined}
      {...rest}
    >
      {title && (
        <header className="ss-card__band">
          <h2 className="ss-card__title" id={headingId}>{title}</h2>
          {action && <div className="ss-card__band-action">{action}</div>}
        </header>
      )}
      <div className="ss-card__body">{children}</div>
    </Tag>
  );
};
