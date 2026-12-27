import { Button, Card, ListRow } from "../../Components";
import { useAppState } from "../../state/AppState";
import { useAuth } from "../../state/AuthState";

import "./More.scss";

// `owner` is shown to people as "Administrator" (see Account.jsx).
const ROLE_LABELS = { owner: "Administrator", manager: "Manager", staff: "Staff" };

// Managers' and owners' home for the pages that don't get their own tab.
export const More = () => {
  const { user, membership, signOut } = useAuth();
  const { state } = useAppState();
  const linkedEmployee = state.employees.find((employee) => employee.id === membership?.employeeId);
  const name = linkedEmployee?.name
    || [user?.user_metadata?.first_name, user?.user_metadata?.last_name].filter(Boolean).join(" ")
    || user?.email
    || "";
  const roleLabel = ROLE_LABELS[membership?.accountRole] ?? "";

  return (
    <div className="more">
      <Card title="Schedule setup" flush>
        <ListRow label="Settings" detail="Business, hours, shifts and roles" to="/settings" />
        <ListRow label="Guided setup" detail="Review your hours, shifts and team step by step" to="/setup?from=more" />
      </Card>

      <Card title="Schedules" flush>
        <ListRow label="Past schedules" detail="Every week you've saved or published" to="/schedule" />
      </Card>

      <Card title="You" flush>
        <ListRow label="My account" detail={[name, roleLabel].filter(Boolean).join(" · ")} to="/account" />
      </Card>

      <Button className="button-outline more__signout" onClick={signOut}>
        Sign out
      </Button>
    </div>
  );
};
