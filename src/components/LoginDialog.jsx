import React, { useState } from 'react';

export function LoginDialog({ error, onSubmit, onClose, onGuest, canClose }) {
  const [apiKey, setApiKey] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event) => {
    event.preventDefault();
    const trimmed = apiKey.trim();
    if (!trimmed) return;
    setSubmitting(true);
    try {
      const ok = await onSubmit(trimmed);
      if (ok) setApiKey('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (canClose && event.target === event.currentTarget) onClose();
      }}
    >
      <form className="dialog-card" onSubmit={handleSubmit}>
        {canClose && (
          <button
            type="button"
            className="dialog-close"
            onClick={onClose}
            aria-label="Close"
          >
            ×
          </button>
        )}
        <img
  src="/logo.png"
  alt="LogPulse logo"
  width="34"
  height="34"
  style={{ display: 'block', borderRadius: 8, objectFit: 'cover' }}
/>
        <h2>Sign in to LogPulse</h2>
        <p>
          Enter your read-only API key to start a secure <code>HttpOnly</code> session cookie.
          Your key is not stored in browser storage.
        </p>
        <label htmlFor="readApiKey">Read API key</label>
        <input
          id="readApiKey"
          type="password"
          placeholder="Paste your LOGPULSE_READ_KEY"
          autoComplete="off"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          autoFocus
        />
        {error && <div className="dialog-error">{error}</div>}
        <div className="dialog-actions">
          {!canClose && (
            <button type="button" className="secondary" onClick={onGuest}>
              Try as guest
            </button>
          )}
          {canClose && (
            <button type="button" className="secondary" onClick={onClose}>
              Cancel
            </button>
          )}
          <button className="primary" disabled={submitting || !apiKey.trim()}>
            {submitting ? 'Signing in…' : 'Sign in'}
          </button>
        </div>
      </form>
    </div>
  );
}
