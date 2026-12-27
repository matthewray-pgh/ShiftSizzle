import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import App from './App';
import { AppStateProvider } from './state/AppState';
import { AuthProvider } from './state/AuthState';

vi.mock('./lib/supabaseClient', async () => {
  const { createFakeSupabaseClient } = await import('./test/fakeSupabaseClient');
  return { supabase: createFakeSupabaseClient() };
});

const { supabase } = await import('./lib/supabaseClient');
const { seedFakeSupabase } = await import('./test/fakeSupabaseClient');
const { DEFAULT_TEST_EMPLOYEES } = await import('./test/renderView');

const resetFakeSupabase = () => {
  Object.values(supabase.__tables).forEach((rows) => {
    rows.length = 0;
  });
  supabase.__setSession(null);
};

beforeEach(() => {
  resetFakeSupabase();
});

const renderApp = (path, seed = {}) => {
  seedFakeSupabase(supabase, { employees: DEFAULT_TEST_EMPLOYEES, employeeId: '1', ...seed });

  return render(
    <AuthProvider>
      <MemoryRouter initialEntries={[path]}>
        <AppStateProvider>
          <App />
        </AppStateProvider>
      </MemoryRouter>
    </AuthProvider>
  );
};

const tabsIn = (testId) =>
  within(screen.getByTestId(testId)).getAllByRole('link').map((link) => [
    link.textContent.replace(/\d+$/, '').trim(),
    link.getAttribute('href'),
  ]);

const MANAGER_TABS = [
  ['Home', '/'],
  ['Schedule', '/schedule/build'],
  ['Requests', '/requests'],
  ['Team', '/team'],
  ['More', '/more'],
];

const STAFF_TABS = [
  ['Home', '/'],
  ['Schedule', '/schedule'],
  ['Requests', '/requests'],
  ['Me', '/me'],
];

describe('ShiftSizzle application', () => {
  it('renders the dashboard inside the shell by default', async () => {
    renderApp('/');

    expect(await screen.findByRole('heading', { level: 1, name: 'Hi Jen' })).toBeInTheDocument();
    expect(screen.getByText('Coverage')).toBeInTheDocument();
    expect(screen.getAllByText('Schedule').length).toBeGreaterThan(0);
  });

  it('greets by the linked employee\'s roster name, not the raw login email', async () => {
    renderApp('/');

    expect(await screen.findByRole('heading', { level: 1, name: 'Hi Jen' })).toBeInTheDocument();
    expect(screen.queryByText('test-user@example.com')).not.toBeInTheDocument();
  });

  it('falls back to a plain title when not linked to a roster employee', async () => {
    renderApp('/', { employeeId: null });

    await screen.findByText('Coverage');
    expect(screen.getByRole('heading', { level: 1, name: 'Home' })).toBeInTheDocument();
  });

  it('gives managers Home, Schedule, Requests, Team and More, the same in the tab bar and the sidebar', async () => {
    renderApp('/', { accountRole: 'manager' });

    await screen.findByText('Coverage');
    expect(tabsIn('footer-mobile-nav')).toEqual(MANAGER_TABS);
    expect(tabsIn('sidebar-nav')).toEqual(MANAGER_TABS);
  });

  it('gives owners the manager tabs', async () => {
    renderApp('/', { accountRole: 'owner' });

    await screen.findByText('Coverage');
    expect(tabsIn('footer-mobile-nav')).toEqual(MANAGER_TABS);
  });

  it('gives staff Home, Schedule, Requests and Me, the same in the tab bar and the sidebar', async () => {
    renderApp('/', { accountRole: 'staff' });

    await screen.findByTestId('footer-mobile-nav');
    expect(tabsIn('footer-mobile-nav')).toEqual(STAFF_TABS);
    expect(tabsIn('sidebar-nav')).toEqual(STAFF_TABS);
  });

  it('marks the current tab, and keeps More lit on pages opened from More', async () => {
    renderApp('/settings', { accountRole: 'manager' });

    const nav = await screen.findByTestId('footer-mobile-nav');
    expect(within(nav).getByRole('link', { name: 'More' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back' })).toHaveAttribute('href', '/more');
  });

  it('has no bell and no header account button', async () => {
    renderApp('/');

    await screen.findByText('Coverage');
    expect(screen.queryByRole('button', { name: 'Notifications' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('My account')).not.toBeInTheDocument();
  });

  it('lets managers reach their account and sign out from More', async () => {
    renderApp('/more', { accountRole: 'manager' });

    expect(await screen.findByRole('link', { name: /My account/ })).toHaveAttribute('href', '/account');
    expect(screen.getByRole('link', { name: /Settings/ })).toHaveAttribute('href', '/settings');
    expect(screen.getByRole('link', { name: /Past schedules/ })).toHaveAttribute('href', '/schedule');

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(screen.queryByTestId('footer-mobile-nav')).not.toBeInTheDocument());
  });

  it('lets owners reach their account and sign out from More', async () => {
    renderApp('/more', { accountRole: 'owner' });

    expect(await screen.findByRole('link', { name: /My account/ })).toHaveAttribute('href', '/account');
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it('lets staff reach their account and sign out from Me', async () => {
    renderApp('/me', { accountRole: 'staff', employeeId: '7' });

    expect(await screen.findByRole('heading', { level: 1, name: 'Ariana Cole' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Sign out/ }));
    await waitFor(() => expect(screen.queryByTestId('footer-mobile-nav')).not.toBeInTheDocument());
  });

  it('sends staff who open More back home', async () => {
    renderApp('/more', { accountRole: 'staff' });

    await screen.findByTestId('footer-mobile-nav');
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument();
    expect(within(screen.getByTestId('footer-mobile-nav')).getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
  });

  it('sends staff who open Team back home', async () => {
    renderApp('/team', { accountRole: 'staff', employeeId: '7' });

    expect(await screen.findByRole('heading', { level: 1, name: 'Hi Ariana' })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Search employees')).not.toBeInTheDocument();
  });

  it('shows managers an approvals empty state on Requests', async () => {
    renderApp('/requests', { accountRole: 'manager' });

    expect(await screen.findByText('Nothing waiting for you')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Requests' })).toBeInTheDocument();
  });

  it('shows staff a different empty state on Requests', async () => {
    renderApp('/requests', { accountRole: 'staff' });

    expect(await screen.findByText('No requests yet')).toBeInTheDocument();
    expect(screen.queryByText('Nothing waiting for you')).not.toBeInTheDocument();
    expect(screen.getByText('Time off and shift cover')).toBeInTheDocument();
  });

  it('renders the team management view on the team route', async () => {
    renderApp('/team');

    // Wait on the search box specifically, not the "Add Employee" text —
    // that label now also appears (briefly, pre-hydration) on the
    // empty-roster state's consolidated add-employee menu button.
    expect(await screen.findByPlaceholderText('Search employees')).toBeInTheDocument();
    expect(screen.getByText('Add Employee')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Team' })).toBeInTheDocument();
    expect(screen.getByText('7 people')).toBeInTheDocument();
  });
});
