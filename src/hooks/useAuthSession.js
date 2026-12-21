import { useCallback, useEffect, useState } from 'react';

export function useAuthSession() {
  const [authenticated, setAuthenticated] = useState(false);
  const [checking, setChecking] = useState(true);
  const [loginDialogOpen, setLoginDialogOpen] = useState(false);
  const [loginError, setLoginError] = useState('');

  const checkSession = useCallback(async () => {
    setChecking(true);
    try {
      const response = await fetch('/auth/session', { credentials: 'same-origin' });
      const ok = response.ok;
      setAuthenticated(ok);
      if (!ok) setLoginDialogOpen(true);
    } catch {
      setAuthenticated(false);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    checkSession();
  }, [checkSession]);

  const login = useCallback(async (apiKey) => {
    setLoginError('');
    const response = await fetch('/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    });

    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const message = body.error || `Sign in failed (${response.status})`;
      setLoginError(message);
      return false;
    }

    setAuthenticated(true);
    setLoginDialogOpen(false);
    setLoginError('');
    return true;
  }, []);

  const logout = useCallback(async () => {
    await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
    setAuthenticated(false);
    setLoginDialogOpen(true);
  }, []);

  const markUnauthenticated = useCallback(() => {
    setAuthenticated(false);
    setLoginDialogOpen(true);
  }, []);

  return {
    authenticated,
    checking,
    loginDialogOpen,
    setLoginDialogOpen,
    loginError,
    setLoginError,
    login,
    logout,
    markUnauthenticated,
  };
}
