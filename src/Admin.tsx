import { useCallback, useEffect, useRef, useState } from "react";
import {
  AdminUnauthorized,
  createAdminClient,
  describeActivity,
  elevenLabsUsd,
  formatIssued,
  formatRemaining,
  formatUsd,
  meter,
  NO_PENDING,
  pendingRow,
  requestCode,
  runningOut,
  unusedEngine,
  verifyCode,
  withPending,
  type InterviewKey,
  type IssuedKey,
  type Meter,
  type PendingChanges,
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

  // The Worker stores a key at once but lists it a minute or so later, and likewise for a revoke.
  const pending = useRef<PendingChanges>(NO_PENDING);
  const show = useCallback((list: InterviewKey[]) => {
    const merged = withPending(list, pending.current, Date.now());
    pending.current = merged.pending;
    setKeys(merged.keys);
  }, []);

  const refresh = useCallback(
    async (secret: string) => {
      const client = createAdminClient(workerUrl, secret);
      show(await client.list());
      setAuthed(true);
      setError(null);
    },
    [workerUrl, show],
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
        if (version === listVersion.current) show(list);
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
  }, [authed, session, workerUrl, show]);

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
      pending.current = { ...pending.current, issued: [...pending.current.issued, pendingRow(key)] };
      setFresh(key);
      setCopied(false);
      setLabel("");
      show(await client.list());
    });

  const revoke = (id: string) =>
    run(async () => {
      const client = createAdminClient(workerUrl, session);
      await client.revoke(id);
      pending.current = { ...pending.current, revoked: [...pending.current.revoked, id] };
      if (fresh?.id === id) setFresh(null);
      show(await client.list());
    });

  const switchEngine = (k: InterviewKey) =>
    run(async () => {
      const client = createAdminClient(workerUrl, session);
      const next: Engine = k.engine === "deepgram" ? "elevenlabs" : "deepgram";
      await client.setEngine(k.id, next);
      const issued = pending.current.issued.map((p) => (p.id === k.id ? { ...p, engine: next } : p));
      pending.current = { ...pending.current, issued };
      show(await client.list());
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
    pending.current = NO_PENDING;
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
    <div className="adm">
      <header className="adm-topbar">
        <div className="adm-brand">
          <i aria-hidden="true" />
          voice-lab <span>/ admin</span>
        </div>
        <span className="adm-sp" />
        <button className="adm-ghost" type="button" onClick={signOut}>
          Sign out
        </button>
      </header>

      <main className="adm-main">
        <div className="adm-pagehead">
          <h1>Session keys</h1>
          <p>Issue a key for the session, revoke it when the session ends.</p>
        </div>

        <section className="adm-card adm-issue" aria-label="Issue a key">
          <div className="adm-field adm-grow">
            <label className="adm-lbl" htmlFor="admin-label">
              Candidate
            </label>
            <input
              className="adm-input"
              id="admin-label"
              value={label}
              placeholder="Candidate name"
              onChange={(e) => setLabel(e.target.value)}
            />
          </div>
          <div className="adm-field">
            <span className="adm-lbl">Valid for</span>
            <div className="adm-seg">
              {TTL_CHOICES.map((h) => (
                <button key={h} type="button" aria-pressed={hours === h} onClick={() => setHours(h)}>
                  {h}h
                </button>
              ))}
            </div>
          </div>
          <div className="adm-field">
            <span className="adm-lbl">Engine</span>
            <div className="adm-seg">
              {ENGINES.map((e) => (
                <button key={e} type="button" aria-pressed={engine === e} onClick={() => setEngine(e)}>
                  {ENGINE_LABEL[e]}
                </button>
              ))}
            </div>
          </div>
          <button className="adm-btn" type="button" onClick={issue} disabled={busy}>
            {busy ? "Working…" : "Issue key"}
          </button>
        </section>

        {error && <p className="admin-error adm-error">{error}</p>}

        {fresh && (
          <div className="adm-fresh">
            <b>Key issued</b>
            <code>{fresh.token}</code>
            <button className="adm-copy" type="button" onClick={() => copy(fresh.token)}>
              {copied ? "Copied" : "Copy"}
            </button>
            <span className="adm-note">Shown once. Copy it now.</span>
          </div>
        )}

        <div className="adm-tablehead">
          <h2>Active keys</h2>
          <span className="adm-count">{keys.length}</span>
          <span className="adm-sp" />
          <span className="adm-lbl adm-aside">Expired keys disappear on their own</span>
        </div>

        <section className="adm-card">
          {keys.length === 0 ? (
            <div className="adm-empty">
              <div className="adm-empty-ic" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  <circle cx="8" cy="15" r="4" />
                  <path d="m11 12 9-9m-3 3 3 3" />
                </svg>
              </div>
              <h3>No active keys</h3>
              <p>Issue one above when a candidate is ready to start. Expired keys disappear on their own.</p>
            </div>
          ) : (
            <div className="adm-tablewrap">
              <table className="adm-table">
                <thead>
                  <tr>
                    <th scope="col">Candidate</th>
                    <th scope="col">Key</th>
                    <th scope="col">Left</th>
                    <th scope="col">Last activity</th>
                    <th scope="col">LLM</th>
                    <th scope="col">Deepgram</th>
                    <th scope="col">ElevenLabs</th>
                    <th scope="col">Engine</th>
                    <th scope="col" className="adm-r">
                      <span className="adm-sr">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => (
                    <KeyRow
                      key={k.id}
                      k={k}
                      now={now}
                      busy={busy}
                      onSwitch={() => switchEngine(k)}
                      onRevoke={() => revoke(k.id)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

const ENGINES = Object.keys(ENGINE_LABEL) as Engine[];

function KeyRow({
  k,
  now,
  busy,
  onSwitch,
  onRevoke,
}: {
  k: InterviewKey;
  now: number;
  busy: boolean;
  onSwitch: () => void;
  onRevoke: () => void;
}) {
  const activity = describeActivity(k, now);
  const elevenLabs = elevenLabsUsd(k);
  return (
    <tr>
      <td className="adm-who-c">
        <span className="adm-who">
          {k.label || "unnamed"}
          <small>{formatIssued(k)}</small>
        </span>
      </td>
      <td data-l="Key">
        <code className="adm-key">{k.hint}</code>
      </td>
      <td data-l="Left" className="adm-left" data-low={runningOut(k.expiresAt, now)}>
        {formatRemaining(k.expiresAt, now)}
      </td>
      <td data-l="Last activity">
        {activity ? (
          <span className="adm-act">
            <span className="adm-dot" data-state={activity.state} />
            <span data-state={activity.state}>
              {activity.text}
              {activity.detail && <span className="adm-sub">{activity.detail}</span>}
            </span>
          </span>
        ) : (
          <Dash />
        )}
      </td>
      <td data-l="LLM">
        {k.spentUsd === undefined && k.budgetUsd !== undefined ? (
          <NoCounter />
        ) : (
          <MeterCell m={meter(k.spentUsd, k.budgetUsd)} />
        )}
      </td>
      <td data-l="Deepgram">
        {k.voiceUnavailable ? (
          <NoCounter />
        ) : unusedEngine(k, "deepgram", k.deepgramUsd) ? (
          <Dash />
        ) : (
          <MeterCell m={meter(k.deepgramUsd, k.voiceBudgetUsd)} />
        )}
      </td>
      <td data-l="ElevenLabs">
        {k.voiceUnavailable ? (
          <NoCounter />
        ) : elevenLabs === undefined || unusedEngine(k, "elevenlabs", elevenLabs) ? (
          <Dash />
        ) : (
          <span className="adm-num">{formatUsd(elevenLabs)}</span>
        )}
      </td>
      <td data-l="Engine" className="adm-full">
        <div className="adm-seg adm-seg-sm">
          {ENGINES.map((e) => (
            <button
              key={e}
              type="button"
              aria-pressed={k.engine === e}
              aria-label={k.engine === e ? undefined : `Switch to ${ENGINE_LABEL[e]}`}
              disabled={busy}
              onClick={k.engine === e ? undefined : onSwitch}
            >
              {ENGINE_LABEL[e]}
            </button>
          ))}
        </div>
      </td>
      <td className="adm-r adm-full">
        <button
          className="adm-revoke"
          type="button"
          aria-label={`Revoke key for ${k.label || "unnamed"}`}
          onClick={onRevoke}
        >
          Revoke
        </button>
      </td>
    </tr>
  );
}

const Dash = () => <span className="adm-faint">—</span>;

const NoCounter = () => (
  <span className="adm-na" title="Usage counter is unavailable">
    n/a <span className="adm-chip">no counter</span>
  </span>
);

function MeterCell({ m }: { m: Meter | null }) {
  if (!m) return <Dash />;
  return (
    <div className="adm-meter" data-level={m.level}>
      <div className="adm-v">
        <b>{m.spent}</b>
        <em>/ {m.budget}</em>
      </div>
      <div className="adm-bar">
        <i style={{ width: `${m.share * 100}%` }} />
      </div>
    </div>
  );
}
