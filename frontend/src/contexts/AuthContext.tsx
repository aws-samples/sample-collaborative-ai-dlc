import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useRef,
} from 'react';
import type { ReactNode } from 'react';
import { authService } from '../services/auth';
import type { User } from '../services/auth';
import {
  armSessionExpiry,
  currentSessionEpoch,
  isSessionExpiryNotified,
  onSessionExpired,
  resetSessionExpiry,
} from '../services/sessionExpiry';
import { bindUserCache, endUserCache } from '@/lib/persistentCache';
import { notificationDevicesService } from '@/services/notificationDevices';

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  /** True when the user belongs to the Cognito `platform-admin` group.
   *  UI-only soft gate — the backend independently enforces the same check. */
  isPlatformAdmin: boolean;
  needsNewPassword: boolean;
  needsDisplayName: boolean;
  login: (username: string, password: string) => Promise<void>;
  loginWithSso: (providerName: string, returnTo: string) => Promise<void>;
  completeSsoLogin: () => Promise<string>;
  completeNewPassword: (newPassword: string) => Promise<void>;
  // Password self-service leaves the session as it is, so unlike login these
  // never toggle isLoading (which would unmount the protected page mid-form).
  changePassword: (oldPassword: string, newPassword: string) => Promise<void>;
  requestPasswordReset: (username: string) => Promise<void>;
  confirmPasswordReset: (
    username: string,
    confirmationCode: string,
    newPassword: string,
  ) => Promise<void>;
  setDisplayName: (name: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

interface AuthProviderProps {
  children: ReactNode;
}

export const AuthProvider: React.FC<AuthProviderProps> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [needsNewPassword, setNeedsNewPassword] = useState(false);
  const [needsDisplayName, setNeedsDisplayName] = useState(false);
  const userRef = useRef<User | null>(null);
  const authGenerationRef = useRef(0);
  userRef.current = user;

  const acceptUser = useCallback((next: User) => {
    const binding = bindUserCache(next.userId);
    if (binding === 'session-ended' || binding === 'different-user') {
      if (binding === 'different-user') endUserCache('user-switch');
      // A new sign-in after logout/expiry gets a clean document, including
      // lazy pages, query caches, and any pending work from the former session.
      window.location.reload();
      return false;
    }
    // Authenticated identity data without a stable subject cannot safely
    // access user-scoped caches. Fail closed without creating a reload loop.
    if (binding === 'missing-user') {
      if (userRef.current) {
        userRef.current = null;
        endUserCache();
        setUser(null);
      }
      return false;
    }
    userRef.current = next;
    setUser(next);
    setNeedsDisplayName(!next.displayName);
    return true;
  }, []);

  useEffect(
    () =>
      onSessionExpired(() => {
        // Invalidate an initial auth/profile lookup that may still be pending,
        // including the window where it has found Cognito state but has not
        // accepted an application user yet.
        authGenerationRef.current++;
        const wasSignedIn = userRef.current !== null;
        userRef.current = null;
        setUser(null);
        setNeedsNewPassword(false);
        setNeedsDisplayName(false);
        // Nobody was signed in (e.g. an API call from a public route): there is
        // no Amplify state or persisted cache to tear down.
        if (!wasSignedIn) return;
        endUserCache('session-expired');
        // Best-effort: the session may already be invalid server-side.
        // Browser push stays on: a session that ran out is not the person
        // leaving this browser, and push is there for a closed application.
        void authService.logout().catch((error) => {
          console.error('Sign-out after session expiry failed:', error);
        });
      }),
    [],
  );

  const checkAuthState = useCallback(async () => {
    const epoch = currentSessionEpoch();
    const generation = authGenerationRef.current;
    const stillCurrent = () =>
      !isSessionExpiryNotified() &&
      authGenerationRef.current === generation &&
      currentSessionEpoch() === epoch;
    try {
      if (!stillCurrent()) return;
      const isAuth = await authService.isAuthenticated();
      if (!stillCurrent()) return;
      if (isAuth) {
        // Re-arm without a new epoch: requests fired at mount carry the current
        // one and their 401s must still be able to report an expiry.
        armSessionExpiry();
        const currentUser = await authService.getCurrentUser();
        if (stillCurrent()) acceptUser(currentUser);
      }
    } catch (error) {
      console.error('Auth state check failed:', error);
    } finally {
      setIsLoading(false);
    }
  }, [acceptUser]);

  useEffect(() => {
    void checkAuthState();
  }, [checkAuthState]);

  const login = useCallback(
    async (username: string, password: string) => {
      setIsLoading(true);
      try {
        const result = await authService.login(username, password);
        resetSessionExpiry();
        if (result.nextStep === 'NEW_PASSWORD_REQUIRED') {
          setNeedsNewPassword(true);
        } else if (result.user) {
          acceptUser(result.user);
        }
      } catch (error) {
        console.error('Login failed:', error);
        throw error;
      } finally {
        setIsLoading(false);
      }
    },
    [acceptUser],
  );

  const completeNewPassword = useCallback(
    async (newPassword: string) => {
      setIsLoading(true);
      try {
        const authedUser = await authService.completeNewPassword(newPassword);
        resetSessionExpiry();
        setNeedsNewPassword(false);
        acceptUser(authedUser);
      } catch (error) {
        console.error('Password change failed:', error);
        throw error;
      } finally {
        setIsLoading(false);
      }
    },
    [acceptUser],
  );

  const loginWithSso = useCallback(async (providerName: string, returnTo: string) => {
    setIsLoading(true);
    try {
      await authService.loginWithSso(providerName, returnTo);
    } finally {
      setIsLoading(false);
    }
  }, []);

  const completeSsoLogin = useCallback(async () => {
    setIsLoading(true);
    try {
      const authedUser = await authService.completeSsoLogin();
      resetSessionExpiry();
      if (!acceptUser(authedUser)) return window.location.pathname;
      return authService.consumeReturnTo();
    } finally {
      setIsLoading(false);
    }
  }, [acceptUser]);

  const setDisplayName = useCallback(
    async (name: string) => {
      setIsLoading(true);
      try {
        await authService.updateProfile(name);
        const updatedUser = await authService.getCurrentUser();
        if (acceptUser(updatedUser)) setNeedsDisplayName(false);
      } catch (error) {
        console.error('Set display name failed:', error);
        throw error;
      } finally {
        setIsLoading(false);
      }
    },
    [acceptUser],
  );

  const logout = useCallback(async () => {
    authGenerationRef.current++;
    setIsLoading(true);
    try {
      // A push subscription belongs to the browser and would keep receiving
      // the notifications of this person after they signed out.
      await notificationDevicesService.endForSignOut(userRef.current?.userId);
      await authService.logout();
      endUserCache();
      userRef.current = null;
      setUser(null);
      setNeedsNewPassword(false);
      setNeedsDisplayName(false);
    } catch (error) {
      console.error('Logout failed:', error);
      throw error;
    } finally {
      setIsLoading(false);
    }
  }, []);

  const value = useMemo<AuthContextType>(
    () => ({
      user,
      isLoading,
      isAuthenticated: !!user,
      isPlatformAdmin: !!user?.groups?.includes('platform-admin'),
      needsNewPassword,
      needsDisplayName,
      login,
      loginWithSso,
      completeSsoLogin,
      completeNewPassword,
      changePassword: authService.changePassword,
      requestPasswordReset: authService.requestPasswordReset,
      confirmPasswordReset: authService.confirmPasswordReset,
      setDisplayName,
      logout,
    }),
    [
      completeNewPassword,
      completeSsoLogin,
      isLoading,
      login,
      loginWithSso,
      logout,
      needsDisplayName,
      needsNewPassword,
      setDisplayName,
      user,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
