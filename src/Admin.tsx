import { useCallback, useEffect, useRef, useState } from "react";
import {
  AdminUnauthorized,
  createAdminClient,
  formatActivity,
  formatRemaining,
  formatUsage,
  nearAnyBudget,
  requestCode,
  verifyCode,
  type InterviewKey,
  type IssuedKey,
} from "./lib/adminKeys";
import { loadConfig } from "./lib/config";
import { ENGINE_LABEL } from "./lib/engine";
import type { Engine } from "./lib/pipeline/session";
import { loadAdminToken, saveAdminToken, clearAdminToken } from "./lib/tokenStore";
import "./scene/tokens.css";
import "./admin.css";

const TTL_CHOICES = [2, 4, 8];
/** Digits in the code the Worker sends; `CODE_DIGITS` in `worker/signin.js`. */
const CODE_LENGTH = 8;

/**
 * Issues the interview keys we hand candidates. Not linked from anywhere — but the
 * protection is the sign-in, not the obscurity of the path: this route mints credentials
 * that spend our ElevenLabs quota.
 */
export function Admin() {
  const [session, setSession] = useState("");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [authed, setAuthed] = useState(false);
  const [keys, setKeys] = useState<InterviewKey[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hours, setHours] = useState(4);
  const [label, setLabel] = useState("");
  const [engine, setEngine] = useState<Engine>("elevenlabs");
  /** The key just minted, held apart from the list so it can be shown big and copied. */
  const [fresh, setFresh] = useState<IssuedKey | null>(null);
  const [copied, setCopied] = useState(false);
  // Re-rendered once a minute so "3h 40m left" does not quietly go stale on screen.
  const [now, setNow] = useState(() => Date.now());

  const { workerUrl } = loadConfig();

  const refresh = useCallback(
    async (secret: string) => {
      const client = createAdminClient(workerUrl, secret);
      const list = await client.list();
      setKeys(list);
      setAuthed(true);
      setError(null);
    },
    [workerUrl],
  );

  // The session survives a reload the same way the candidate token does — encrypted under
  // a non-extractable key — so a refresh mid-interview does not lock us out of our own tool.
  useEffect(() => {
    let alive = true;
    loadAdminToken().then((saved) => {
      if (!alive || !saved) return;
      setSession(saved);
      refresh(saved).catch(() => clearAdminToken());
    });
    return () => {
      alive = false;
    };
  }, [refresh]);

  /** Bumped by every change to the list; a background answer from before it is dropped. */
  const listVersion = useRef(0);
  const polling = useRef(false);

  // The list is fetched again too, or a key's activity would show what it was at sign-in.
  useEffect(() => {
    if (!authed || !session) return;
    const poll = async () => {
      if (polling.current) return;
      polling.current = true;
      const version = ++listVersion.current;
      try {
        const list = await createAdminClient(workerUrl, session).list();
        if (version === listVersion.current) setKeys(list);
      } catch (e) {
        if (e instanceof AdminUnauthorized && version === listVersion.current) setAuthed(false);
      } finally {
        polling.current = false;
      }
    };
    const id = setInterval(() => {
      setNow(Date.now());
      void poll();
    }, 60_000);
    return () => {
      clearInterval(id);
      listVersion.current++;
    };
  }, [authed, session, workerUrl]);

  const run = async (fn: () => Promise<void>) => {
    listVersion.current++;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof AdminUnauthorized ? "That code did not work." : String(e));
      if (e instanceof AdminUnauthorized) setAuthed(false);
    } finally {
      // Again at the end: a poll started while this ran may have read the list before it changed.
      listVersion.current++;
      setBusy(false);
    }
  };

  const issue = () =>
    run(async () => {
      const client = createAdminClient(workerUrl, session);
      const key = await client.issue(hours, label.trim(), engine);
      setFresh(key);
      setCopied(false);
      setLabel("");
      setKeys(await client.list());
    });

  const revoke = (id: string) =>
    run(async () => {
      const client = createAdminClient(workerUrl, session);
      await client.revoke(id);
      if (fresh?.id === id) setFresh(null);
      setKeys(await client.list());
    });

  const switchEngine = (k: InterviewKey) =>
    run(async () => {
      const client = createAdminClient(workerUrl, session);
      await client.setEngine(k.id, k.engine === "deepgram" ? "elevenlabs" : "deepgram");
      setKeys(await client.list());
    });

  const copy = async (token: string) => {
    await navigator.clipboard.writeText(token);
    setCopied(true);
  };

  const signOut = async () => {
    listVersion.current++;
    // Local state goes regardless: a Worker that cannot be reached must not keep us signed in here.
    await createAdminClient(workerUrl, session).signOut().catch(() => undefined);
    clearAdminToken();
    setAuthed(false);
    setSession("");
    setKeys([]);
    setFresh(null);
  };

  /** Step one. The worker answers the same for any address, so there is nothing to branch on. */
  const askCode = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      await requestCode(workerUrl, email);
      setCodeSent(true);
    });
  };

  /** Step two: the code buys a session, and the page carries on as before. */
  const enterCode = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const granted = await verifyCode(workerUrl, email, code);
      await saveAdminToken(granted);
      setSession(granted);
      await refresh(granted);
      setCode("");
    });
  };

  if (!authed) {
    return (
      <main className="shell admin-shell">
        <header className="masthead">
          <h1>voice-lab admin</h1>
          <p>The code arrives as a Slack DM from our bot.</p>
        </header>
        <section className="panel">
          {!codeSent ? (
            <form className="panel-body admin-signin" onSubmit={askCode}>
              <label htmlFor="admin-email">Work email</label>
              <input
                id="admin-email"
                type="email"
                autoFocus
                autoComplete="email"
                placeholder="you@unimatch.ai"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <button className="talk" type="submit" disabled={busy || !email.includes("@")}>
                {busy ? "Sending…" : "Send me a code"}
              </button>
              {error && <p className="admin-error">{error}</p>}
            </form>
          ) : (
            <form className="panel-body admin-signin" onSubmit={enterCode}>
              <label htmlFor="admin-code">Code from Slack</label>
              <input
                id="admin-code"
                inputMode="numeric"
                autoFocus
                autoComplete="one-time-code"
                maxLength={CODE_LENGTH}
                placeholder={"0".repeat(CODE_LENGTH)}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              />
              <button className="talk" type="submit" disabled={busy || code.length !== CODE_LENGTH}>
                {busy ? "Checking…" : "Sign in"}
              </button>
              <p className="admin-hint">
                If the address is on the list, the code is already in your DMs. Good for 10
                minutes.{" "}
                <button
                  type="button"
                  className="admin-linkish"
                  onClick={() => {
                    setCodeSent(false);
                    setCode("");
                  }}
                >
                  Use another address
                </button>
              </p>
              {error && <p className="admin-error">{error}</p>}
            </form>
          )}
        </section>
      </main>
    );
  }

  return (
    <main className="shell admin-shell">
      <header className="masthead">
        <h1>voice-lab admin</h1>
        <p>Issue a key for the session, revoke it when the session ends.</p>
      </header>

      <section className="panel">
        <div className="panel-head">
          <span className="readout">Issue a key</span>
          <span className="spacer" />
          <button className="admin-link" type="button" onClick={signOut}>
            Sign out
          </button>
        </div>
        <div className="panel-body admin-issue">
          <label htmlFor="admin-label">Who is it for</label>
          <input
            id="admin-label"
            value={label}
            placeholder="Candidate name"
            onChange={(e) => setLabel(e.target.value)}
          />

          <span className="admin-ttl-label">Valid for</span>
          <div className="admin-ttl">
            {TTL_CHOICES.map((h) => (
              <button
                key={h}
                type="button"
                className="admin-chip"
                data-on={hours === h}
                onClick={() => setHours(h)}
              >
                {h}h
              </button>
            ))}
          </div>

          <span className="admin-ttl-label">Engine</span>
          <div className="admin-ttl">
            {(Object.keys(ENGINE_LABEL) as Engine[]).map((e) => (
              <button
                key={e}
                type="button"
                className="admin-chip"
                data-on={engine === e}
                onClick={() => setEngine(e)}
              >
                {ENGINE_LABEL[e]}
              </button>
            ))}
          </div>

          <button className="talk" type="button" onClick={issue} disabled={busy}>
            {busy ? "Working…" : "Issue key"}
          </button>

          {fresh && (
            <div className="admin-fresh">
              <code>{fresh.token}</code>
              <button className="admin-copy" type="button" onClick={() => copy(fresh.token)}>
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          )}
          {error && <p className="admin-error">{error}</p>}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <span className="readout">Active keys</span>
        </div>
        <div className="panel-body">
          {keys.length === 0 ? (
            <p className="hint">No keys issued. Expired ones disappear on their own.</p>
          ) : (
            <ul className="admin-list">
              {keys.map((k) => (
                <li key={k.id}>
                  <span className="admin-who">{k.label || "unnamed"}</span>
                  <code className="admin-token">{k.hint}</code>
                  <span className="admin-left">{formatRemaining(k.expiresAt, now)}</span>
                  <span className="admin-spend" data-near={nearAnyBudget(k)}>
                    {formatUsage(k)}
                  </span>
                  <span className="admin-activity">{formatActivity(k, now)}</span>
                  <span className="admin-engine" data-engine={k.engine}>
                    {ENGINE_LABEL[k.engine]}
                  </span>
                  <button
                    className="admin-link"
                    type="button"
                    disabled={busy}
                    onClick={() => switchEngine(k)}
                  >
                    Switch to {ENGINE_LABEL[k.engine === "deepgram" ? "elevenlabs" : "deepgram"]}
                  </button>
                  <button className="admin-link" type="button" onClick={() => revoke(k.id)}>
                    Revoke
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </main>
  );
}
