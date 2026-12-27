import { Link, useLocation } from "react-router-dom";

import { getUnresolvedScheduleItems, useAppState } from "../state/AppState";
import { useAuth } from "../state/AuthState";
import logo from "../Assets/ShiftSizzle.Logo.OnDark.png";

import "./Layout.scss";

// Tabs by role. The phone tab bar and the wide-screen sidebar both read this
// list, so they always show the same labels, in the same order, to the same
// routes. `match` lists the other paths that keep a tab lit (pages opened
// from More count as More).
const MANAGER_TABS = [
  { key: "home", label: "Home", to: "/", icon: "fa-house", match: ["/"] },
  { key: "schedule", label: "Schedule", to: "/schedule/build", icon: "fa-calendar", match: ["/schedule/build"] },
  { key: "requests", label: "Requests", to: "/requests", icon: "fa-right-left", match: ["/requests"] },
  { key: "team", label: "Team", to: "/team", icon: "fa-user-group", match: ["/team"] },
  { key: "more", label: "More", to: "/more", icon: "fa-ellipsis", match: ["/more", "/settings", "/account", "/schedule"] },
];

const STAFF_TABS = [
  { key: "home", label: "Home", to: "/", icon: "fa-house", match: ["/"] },
  { key: "schedule", label: "Schedule", to: "/schedule", icon: "fa-calendar", match: ["/schedule"] },
  { key: "requests", label: "Requests", to: "/requests", icon: "fa-right-left", match: ["/requests"] },
  { key: "me", label: "Me", to: "/me", icon: "fa-user", match: ["/me", "/account"] },
];

export const getTabsForRole = (accountRole) => (accountRole === "staff" ? STAFF_TABS : MANAGER_TABS);

const isTabActive = (tab, pathname) => tab.match.includes(pathname);

const formatToday = (date = new Date()) =>
  date.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });

// What the navy header says on each route: a small grey line over a large
// white title, plus a back link on pages opened from More.
const getHeader = (pathname, { canManage, place, firstName, accountName, jobTitle, activeCount }) => {
  const placeLine = place || undefined;
  switch (pathname) {
    case "/":
      return {
        title: firstName ? `Hi ${firstName}` : "Home",
        subtitle: [place, formatToday()].filter(Boolean).join(" · "),
      };
    case "/schedule/build":
      return { title: "Schedule", subtitle: placeLine };
    case "/schedule":
      return canManage
        ? { title: "Past schedules", subtitle: placeLine, back: "/more" }
        : { title: "Schedule", subtitle: placeLine };
    case "/requests":
      return {
        title: "Requests",
        subtitle: canManage ? placeLine : "Time off and shift cover",
      };
    case "/team":
      return {
        title: "Team",
        subtitle: `${activeCount} ${activeCount === 1 ? "person" : "people"}`,
      };
    case "/more":
      return { title: "More", subtitle: placeLine };
    case "/me":
      return {
        title: accountName || "Me",
        subtitle: [jobTitle, place].filter(Boolean).join(" · ") || undefined,
      };
    case "/account":
      return canManage
        ? { title: "My account", subtitle: placeLine, back: "/more" }
        : { title: "My account", subtitle: placeLine, back: "/me" };
    case "/settings":
      return { title: "Settings", subtitle: placeLine, back: "/more" };
    case "/setup":
      return { title: "Set up your schedule", subtitle: placeLine };
    default:
      return { title: "ShiftSizzle", subtitle: placeLine };
  }
};

export const Layout = ({ children }) => {
  const location = useLocation();
  const { user, membership } = useAuth();
  const { state } = useAppState();
  const accountRole = membership?.accountRole;
  const canManage = accountRole !== "staff";
  const tabs = getTabsForRole(accountRole);
  // Calm, static count of outstanding schedule work — no escalation (§5).
  const scheduleBadge = canManage ? getUnresolvedScheduleItems(state).length : 0;

  // A linked employee's roster name is the source of truth (see Account.jsx)
  // — prefer it over the auth profile's first/last name, which unlinked
  // users still edit directly.
  const linkedEmployee = state.employees.find((employee) => employee.id === membership?.employeeId);
  const accountName = linkedEmployee?.name
    || [user?.user_metadata?.first_name, user?.user_metadata?.last_name].filter(Boolean).join(" ");
  const firstName = linkedEmployee?.name?.split(/\s+/)[0] || user?.user_metadata?.first_name || "";
  const place = state.settings?.locationName || state.settings?.businessName || "";
  const activeCount = state.employees.filter((employee) => employee.status !== "archived").length;

  const header = getHeader(location.pathname, {
    canManage,
    place,
    firstName,
    accountName: accountName || user?.email,
    jobTitle: linkedEmployee?.title || linkedEmployee?.roles?.[0],
    activeCount,
  });

  // Setup is full-screen: no header, sidebar or tab bar until it's done.
  // Its own "Save and exit" and the browser's Back button lead back out.
  if (location.pathname === "/setup") {
    return (
      <div className="layout layout--fullscreen">
        <main className="layout__fullscreen">{children}</main>
      </div>
    );
  }

  return (
    <div className={`layout layout--${canManage ? "manager" : "staff"}`}>
      <aside className="layout__sidebar">
        <Link className="layout__brand-link" to="/" aria-label="ShiftSizzle home">
          <img className="layout__brand-logo" src={logo} alt="ShiftSizzle" />
        </Link>
        <TabNav
          className="layout__sidebar-nav"
          testId="sidebar-nav"
          tabs={tabs}
          pathname={location.pathname}
          scheduleBadge={scheduleBadge}
        />
      </aside>

      <div className="layout__body">
        <header className="layout__header">
          {header.back && (
            <Link className="layout__header-back" to={header.back} aria-label="Back">
              <i className="fas fa-chevron-left" aria-hidden="true"></i>
            </Link>
          )}
          <div className="layout__header-copy">
            {header.subtitle && <p className="layout__header-subtitle">{header.subtitle}</p>}
            <h1 className="layout__header-title">{header.title}</h1>
          </div>
          {/* The notifications bell returns in step 6, with in-app notices. */}
        </header>

        <main className="layout__content">
          {children}
        </main>
      </div>

      <TabNav
        className="layout__tabbar"
        testId="footer-mobile-nav"
        tabs={tabs}
        pathname={location.pathname}
        scheduleBadge={scheduleBadge}
      />
    </div>
  );
};

const TabNav = ({ className, testId, tabs, pathname, scheduleBadge = 0 }) => (
  <nav className={`layout__nav ${className}`} data-testid={testId} aria-label="Main">
    {tabs.map((tab) => {
      const active = isTabActive(tab, pathname);
      const showBadge = tab.key === "schedule" && scheduleBadge > 0;
      return (
        <Link
          key={tab.key}
          to={tab.to}
          className={`layout__nav-link ${active ? "active" : ""}`.trim()}
          aria-current={active ? "page" : undefined}
        >
          <i className={`fas ${tab.icon}`} aria-hidden="true"></i>
          <span>{tab.label}</span>
          {showBadge && (
            <span
              className="layout__nav-badge"
              aria-label={`${scheduleBadge} schedule ${scheduleBadge === 1 ? "item needs" : "items need"} attention`}
            >
              {scheduleBadge}
            </span>
          )}
        </Link>
      );
    })}
  </nav>
);
