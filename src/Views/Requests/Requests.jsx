import { Card } from "../../Components";
import { useAuth } from "../../state/AuthState";

import "./Requests.scss";

// Requests arrive in step 5. Until then this is an empty state, worded for
// who is looking: managers approve requests, staff send them.
export const Requests = () => {
  const { membership } = useAuth();
  const canManage = membership?.accountRole !== "staff";

  return (
    <div className="requests">
      <Card>
        <div className="requests__empty">
          <i className="fas fa-right-left requests__empty-icon" aria-hidden="true"></i>
          {canManage ? (
            <>
              <h2 className="requests__empty-title">Nothing waiting for you</h2>
              <p className="requests__empty-copy">
                When someone on your team asks for time off or for cover on a shift, it shows up here for you to approve.
              </p>
            </>
          ) : (
            <>
              <h2 className="requests__empty-title">No requests yet</h2>
              <p className="requests__empty-copy">
                Soon you can ask for time off or for someone to cover one of your shifts from here. Your manager approves each one.
              </p>
            </>
          )}
        </div>
      </Card>
    </div>
  );
};
