import React, { useEffect, useRef, useState } from 'react';
import { Sidebar } from './components/Sidebar.jsx';
import { Topbar } from './components/Topbar.jsx';
import { ExplorerView } from './components/ExplorerView.jsx';
import { IngestionView } from './components/IngestionView.jsx';
import { LoginDialog } from './components/LoginDialog.jsx';
import { useAuthSession } from './hooks/useAuthSession.js';
import { useHealth } from './hooks/useHealth.js';
import { useLogsData } from './hooks/useLogsData.js';
import { useGuestData } from './hooks/useGuestData.js';
import { IngestPanel } from './components/IngestPanel.jsx';
import { usePageVisibility } from './hooks/usePageVisibility.js';

export function App() {
  const [view, setView] = useState('explorer');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [service, setService] = useState('');
  const [level, setLevel] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);

  const isVisible = usePageVisibility();
  const auth = useAuthSession();
  const { healthy, health } = useHealth(isVisible);

  const realData = useLogsData({
    authenticated: auth.authenticated,
    isVisible,
    view,
    service,
    level,
    debouncedQuery,
    autoRefresh,
    onUnauthorized: auth.markUnauthenticated,
  });

  const guest = useGuestData({ service, level, query: debouncedQuery });
  const data = guest.active ? guest : realData;
  const { setLoginDialogOpen } = auth;

  // A guest who reloads the page shouldn't be asked to sign in again
  useEffect(() => {
    if (guest.active && !auth.checking) setLoginDialogOpen(false);
  }, [guest.active, auth.checking, setLoginDialogOpen]);

  // When the demo ends, go back to the sign-in screen
  const wasGuest = useRef(guest.active);
  useEffect(() => {
    if (wasGuest.current && !guest.active) {
      handleClearFilters();
      if (!auth.authenticated) setLoginDialogOpen(true);
    }
    wasGuest.current = guest.active;
  }, [guest.active]);

  // Signing in for real ends the demo
  useEffect(() => {
    if (auth.authenticated && guest.active) guest.exit();
  }, [auth.authenticated, guest.active, guest.exit]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const handleKey = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        const input = document.querySelector('#query');
        if (input) {
          event.preventDefault();
          input.focus();
        }
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, []);

  const handleQueryChange = (value) => {
    setQuery(value);
    data.resetPagination();
  };

  const handleServiceChange = (value) => {
    setService(value);
    data.resetPagination();
  };

  const handleLevelChange = (value) => {
    setLevel(value);
    data.resetPagination();
  };

  const handleClearFilters = () => {
    setQuery('');
    setService('');
    setLevel('');
    data.resetPagination();
  };

  const handleLogout = async () => {
    await auth.logout();
    realData.clearData();
  };

  return (
    <div className="shell">
      <Sidebar
        view={view}
        onSelectView={setView}
        authenticated={auth.authenticated}
        onLogout={handleLogout}
      />
      <main className="main">
        <Topbar
          view={view}
          healthy={healthy}
          health={health}
          authenticated={auth.authenticated}
          onOpenLogin={() => auth.setLoginDialogOpen(true)}
          onLogout={handleLogout}
        />
        <section className="content">
          {guest.active && (
            <div className="dialog-error" style={{ margin: '0 0 16px' }}>
              Guest demo: sample data saved in this browser.
            </div>
          )}
          {guest.active && (
            <IngestPanel ingesting={guest.ingesting} history={guest.history} onIngest={guest.ingest}
              canClear={guest.canClear}
              onClear={() => {
                handleClearFilters();
                guest.clear();
              }}
              onExit={guest.exit}
            />
          )}
          {view === 'explorer' ? (
            <ExplorerView
              stats={data.stats}
              statsLoaded={data.statsLoaded}
              logs={data.logs}
              total={data.total}
              busy={data.busy}
              error={data.error}
              updated={data.updated}
              autoRefresh={autoRefresh}
              setAutoRefresh={setAutoRefresh}
              isVisible={isVisible}
              query={query}
              onQueryChange={handleQueryChange}
              service={service}
              onServiceChange={handleServiceChange}
              level={level}
              onLevelChange={handleLevelChange}
              onClearFilters={handleClearFilters}
              page={data.page}
              hasMore={data.hasMore}
              onPrevPage={data.goPrevPage}
              onNextPage={data.goNextPage}
            />
          ) : (
            <IngestionView
              stats={data.stats}
              statsLoaded={data.statsLoaded}
              error={data.error}
              updated={data.updated}
              autoRefresh={autoRefresh}
              setAutoRefresh={setAutoRefresh}
              isVisible={isVisible}
            />
          )}
          <footer className="page-foot">
            <span>LogPulse · Your logs, in focus.</span>
            {auth.authenticated ? (
              <button type="button" onClick={handleLogout}>
                Sign out <span>↗</span>
              </button>
            ) : (
              <button type="button" onClick={() => auth.setLoginDialogOpen(true)}>
                Sign in <span>↗</span>
              </button>
            )}
          </footer>
        </section>
      </main>

      {!auth.checking && auth.loginDialogOpen && (
        <LoginDialog
          error={auth.loginError}
          onSubmit={auth.login}
          onGuest={() => {
            handleClearFilters();
            guest.start();
            auth.setLoginError('');
            auth.setLoginDialogOpen(false);
          }}
          onClose={() => {
            auth.setLoginError('');
            auth.setLoginDialogOpen(false);
          }}
          canClose={auth.authenticated || guest.active}
        />
      )}
    </div>
  );
}
