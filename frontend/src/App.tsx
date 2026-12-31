import { Suspense } from 'react';
import { ErrorBoundary } from './components/ErrorBoundary';
import {
  createBrowserRouter,
  Routes,
  Route,
  Navigate,
  RouterProvider,
  useLocation,
  useParams,
} from 'react-router';
import { AuthProvider } from './contexts/AuthContext';
import { ThemeProvider } from './components/theme/ThemeProvider';
import { ProtectedRoute } from './components/ProtectedRoute';
import { PushNotifications } from './components/notifications/PushNotifications';
import { TRACKER_PROVIDERS } from './lib/trackerProviders';
import { UnsavedChangesGuard } from './components/UnsavedChangesGuard';
import { RouteFallback } from './components/RouteFallback';
import { APP_ROUTES, type RouteEntry } from './routes/registry';
import {
  AppShell,
  GitOAuthCallback,
  JiraCallback,
  SlackCallback,
  TeamsAccountCallback,
  NotFound,
} from './routes/pages';
// Side effect: starts the bounded prefetch scheduler.
import './lib/prefetch';

// Login stays static so the auth entry point renders without a second fetch;
// every other page is a lazy chunk declared in routes/pages.ts.
import Login from './pages/Login';
import AuthCallback from './pages/AuthCallback';

export { preloadRoute } from './routes/registry';

const routeFallback = <RouteFallback />;

function routeElement({ page: Page, requires }: Pick<RouteEntry, 'page' | 'requires'>) {
  return requires === 'platformAdmin' ? (
    <ProtectedRoute requirePlatformAdmin>
      <Page />
    </ProtectedRoute>
  ) : (
    <Page />
  );
}

// Legacy redirect for the pre-rename /project/* URLs. Rewrites the leading
// path segment to /space while preserving the rest of the path plus any
// query string and hash, so old bookmarks and shared links keep working.
function LegacyProjectRedirect() {
  const params = useParams();
  const { search, hash } = useLocation();
  const rest = params['*'] ?? '';
  return <Navigate to={`/space/${rest}${search}${hash}`} replace />;
}

function AppRouteTree() {
  return (
    <ErrorBoundary>
      <Suspense fallback={routeFallback}>
        <Routes>
          {/* Public routes (no shell) */}
          <Route path="/login" element={<Login />} />
          <Route path="/auth/callback" element={<AuthCallback />} />
          {/* Git provider OAuth callbacks (GitHub, GitLab) — same shape,
                  driven from the tracker registry. Jira has its own component
                  and stays a separate route below. Every provider callback
                  needs the signed-in person: the API stores a grant only for
                  the account that started the authorization. */}
          {(['github-issues', 'gitlab-issues', 'bitbucket-issues', 'azure-devops'] as const).map(
            (id) => (
              <Route
                key={id}
                path={TRACKER_PROVIDERS[id].callbackPath}
                element={
                  <ProtectedRoute>
                    <GitOAuthCallback trackerProviderId={id} />
                  </ProtectedRoute>
                }
              />
            ),
          )}
          <Route
            path="/slack/account/callback"
            element={
              <ProtectedRoute>
                <SlackCallback personal />
              </ProtectedRoute>
            }
          />
          <Route
            path="/teams/account/callback"
            element={
              <ProtectedRoute>
                <TeamsAccountCallback />
              </ProtectedRoute>
            }
          />
          <Route
            path="/slack/callback"
            element={
              <ProtectedRoute requirePlatformAdmin>
                <SlackCallback />
              </ProtectedRoute>
            }
          />
          <Route
            path={TRACKER_PROVIDERS['jira-cloud'].callbackPath}
            element={
              <ProtectedRoute>
                <JiraCallback />
              </ProtectedRoute>
            }
          />

          {/* Protected routes with AppShell layout */}
          <Route
            element={
              <ProtectedRoute>
                <UnsavedChangesGuard>
                  <AppShell />
                </UnsavedChangesGuard>
              </ProtectedRoute>
            }
          >
            {APP_ROUTES.map((entry) => (
              <Route key={entry.path} path={entry.path} element={routeElement(entry)}>
                {entry.children?.map((child) =>
                  child.path ? (
                    <Route key={child.path} path={child.path} element={routeElement(child)} />
                  ) : (
                    <Route key="index" index element={routeElement(child)} />
                  ),
                )}
              </Route>
            ))}

            {/* Legacy redirect: old /project/* bookmarks and links map to
                    the /space/* equivalent, preserving the sub-path + query. */}
            <Route path="/project/*" element={<LegacyProjectRedirect />} />

            <Route path="*" element={<NotFound />} />
          </Route>

          <Route path="/" element={<Navigate to="/dashboard" replace />} />
        </Routes>
      </Suspense>
    </ErrorBoundary>
  );
}

// A data router enables useBlocker so authoring pages can protect SPA links,
// sidebar actions, and browser Back with the same in-product discard dialog.
// The nested Routes tree preserves the existing path table and lazy page split.
//
// Browser push listens next to the route tree, on every page and not only in
// the shell: a push notification that is selected on the sign-in page (the
// session ran out) still has to find the application listening.
const router = createBrowserRouter([
  {
    path: '*',
    element: (
      <>
        <PushNotifications />
        <AppRouteTree />
      </>
    ),
  },
]);

function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <RouterProvider router={router} />
      </AuthProvider>
    </ThemeProvider>
  );
}

export default App;
