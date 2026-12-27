import { Layout } from "./Components/Layout";
import { ProtectedRoute } from "./Components/ProtectedRoute";
import { HydrationGate } from "./Components/HydrationGate";
import { Routes, Route } from "react-router-dom";

import { Dashboard, Scheduler, History, Settings, Team, Account, SetupWizard, More, Requests } from "./Views";
import { SignIn, SignUp, AcceptInvite } from "./Views/Auth";

export default function App() {
  return (
    <Routes>
      <Route path="/sign-in" element={<SignIn />} />
      <Route path="/sign-up" element={<SignUp />} />
      <Route path="/accept-invite" element={<AcceptInvite />} />
      <Route
        path="*"
        element={
          <ProtectedRoute>
            <HydrationGate>
              <Layout>
                <Routes>
                  <Route path="/" element={<Dashboard />} />
                  <Route
                    path="/setup"
                    element={
                      <ProtectedRoute allow={["owner", "manager"]}>
                        <SetupWizard />
                      </ProtectedRoute>
                    }
                  />
                  <Route path="/schedule" element={<History />} />
                  <Route
                    path="/schedule/build"
                    element={
                      <ProtectedRoute allow={["owner", "manager"]}>
                        <Scheduler />
                      </ProtectedRoute>
                    }
                  />
                  <Route path="/requests" element={<Requests />} />
                  {/* Staff have no Team tab; send them Home if they type the URL. */}
                  <Route
                    path="/team"
                    element={
                      <ProtectedRoute allow={["owner", "manager"]}>
                        <Team />
                      </ProtectedRoute>
                    }
                  />
                  <Route path="/account" element={<Account />} />
                  {/* Staff's "Me" tab: their account, with Sign out. */}
                  <Route
                    path="/me"
                    element={
                      <ProtectedRoute allow={["staff"]}>
                        <Account />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/more"
                    element={
                      <ProtectedRoute allow={["owner", "manager"]}>
                        <More />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/settings"
                    element={
                      <ProtectedRoute allow={["owner", "manager"]}>
                        <Settings />
                      </ProtectedRoute>
                    }
                  />
                </Routes>
              </Layout>
            </HydrationGate>
          </ProtectedRoute>
        }
      />
    </Routes>
  );
}