import { Link } from "react-router-dom";

import "./ListRow.scss";

const STATUS_TONES = new Set(["neutral", "warning", "success", "danger", "accent"]);

// One row: a bold label, an optional grey second line, and something on the
// right. Give it `to` (a route) or `onClick` and the whole row becomes the tap
// target with a chevron. Give it `action` (e.g. a Button) and the action sits
// on the right instead. `status` shows coloured text on the right ("Needs 1",
// "Approved"); `statusTone` picks the colour.
export const ListRow = ({
  label,
  detail,
  to,
  onClick,
  action,
  status,
  statusTone = "neutral",
  className = "",
}) => {
  const tone = STATUS_TONES.has(statusTone) ? statusTone : "neutral";
  const interactive = Boolean(to || onClick) && !action;
  const content = (
    <>
      <span className="ss-list-row__text">
        <span className="ss-list-row__label">{label}</span>
        {detail && <span className="ss-list-row__detail">{detail}</span>}
      </span>
      {status && <span className={`ss-list-row__status is-${tone}`}>{status}</span>}
      {action && <span className="ss-list-row__action">{action}</span>}
      {interactive && <i className="fas fa-chevron-right ss-list-row__chevron" aria-hidden="true"></i>}
    </>
  );
  const classes = `ss-list-row ${interactive ? "is-interactive" : ""} ${className}`.replace(/\s+/g, " ").trim();

  if (interactive && to) {
    return <Link className={classes} to={to}>{content}</Link>;
  }
  if (interactive) {
    return <button type="button" className={classes} onClick={onClick}>{content}</button>;
  }
  return <div className={classes}>{content}</div>;
};
