import { useCallback, useState } from "react";
import { saveToken } from "./lib/tokenStore";
import { useAutoDismiss } from "./lib/useAutoDismiss";

/**
 * Token gate for entering and clearing the invite access token stored encrypted in IndexedDB.
 */
export function TokenGate({
  token,
  onChange,
}: {
  token: string;
  onChange: (next: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const clearStorageError = useCallback(() => setStorageError(null), []);
  useAutoDismiss(storageError, clearStorageError);

  return (
    <div className="settings" data-gate={!token}>
      {token ? (
        <div className="settings-block">
          <p className="settings-state">
            Token saved. Press “Start conversation” below and allow the microphone.
          </p>
          <button
            type="button"
            className="settings-secondary"
            disabled={saving}
            onClick={async () => {
              setSaving(true);
              setStorageError(null);
              try {
                await saveToken("");
                onChange("");
              } catch {
                setStorageError("Could not clear access token from browser storage.");
              } finally {
                setSaving(false);
              }
            }}
          >
            Forget token
          </button>
        </div>
      ) : (
        <form
          className="settings-block"
          onSubmit={async (e) => {
            e.preventDefault();
            const next = draft.trim();
            if (!next) return;
            setSaving(true);
            setStorageError(null);
            try {
              await saveToken(next);
              onChange(next);
              setDraft("");
            } catch {
              setStorageError("Could not save access token in browser storage.");
            } finally {
              setSaving(false);
            }
          }}
        >
          <label htmlFor="token">Step 1 — paste your access token</label>
          <div className="settings-row">
            <input
              id="token"
              type="password"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="vibe_…"
              // No autoComplete: not a personal password, no reason to offer password managers.
              autoComplete="off"
              spellCheck={false}
            />
            <button type="submit" disabled={saving || !draft.trim()}>
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
          <p className="settings-hint">
            The token came with your invite. Stored encrypted in this browser, so you
            paste it once.
          </p>
        </form>
      )}
      {storageError && (
        <p className="status-line parent-error-text" role="alert">
          {storageError}
        </p>
      )}
    </div>
  );
}
