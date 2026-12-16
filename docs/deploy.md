# Deploy

Two independent pieces.

## Frontend — GitHub Pages

[`deploy.yml`](../.github/workflows/deploy.yml) builds and publishes on push to `main`.
`VITE_WORKER_URL` comes from a repository variable: the Worker's address is not a secret,
it is gated by its origin list and by the client token.

`VITE_VIBE_TOKEN` is deliberately absent from the published build — it spends a paid quota.
Live mode is unlocked by pasting the token into the page, where it is kept in IndexedDB
under a non-extractable key (see [`tokenStore.ts`](../src/lib/tokenStore.ts)).

## Worker — Cloudflare

[`worker.yml`](../.github/workflows/worker.yml) runs only on changes under `worker/`, so a
frontend edit never redeploys the service that holds the API keys.

Needs two repository secrets:

- `CLOUDFLARE_API_TOKEN` — scoped to `Workers Scripts: Edit` on one account. No DNS, no
  zones, no billing.
- `CLOUDFLARE_ACCOUNT_ID`

The provider keys (`DEEPGRAM_API_KEY`, `OPENROUTER_API_KEY`, `ADMIN_TOKEN`) are bound to the
Worker with `wrangler secret put` and are untouched by a deploy, so they never pass through
CI. So are the two the conversation needs: `ELEVENLABS_AGENT_ID` (the agent; this repository
is public and must not name it) and `AGENT_TICKET_SECRET` (signs the one-minute tickets for
`/agent/ws` and `/deepgram/ws`, any random string, e.g. `openssl rand -hex 32`). Without either,
`/agent/token` answers `503` naming the missing one, and `/deepgram-token` does the same for
`AGENT_TICKET_SECRET` and `DEEPGRAM_API_KEY`. Replacing the agent is one `wrangler secret put
ELEVENLABS_AGENT_ID`, no deploy. `ELEVENLABS_API_KEY` (read access to Agents conversations)
lets the admin list show what ElevenLabs actually billed; without it voice is estimated at
list price.

A Worker deployed without `OPENROUTER_API_KEY` runs as before; only the LLM proxy answers
`503`. Put the secret before telling a candidate about the proxy. The proxy's spend meter is
a Durable Object class (`LlmBudget`, migration `v2`), created by the deploy itself.

## Interview keys

Every caller gets a short-lived key, issued from `?admin` and kept in the `KEYS` KV
namespace; there is no permanent one. Setup and the endpoints:
[`worker/README.md`](../worker/README.md).

## Recording fixtures

`?record` adds a control that saves the conversation to a JSON file when it ends — lines
with timings plus the metrics of every turn. It is off unless asked for, so the published
page is unchanged. The files it produces are what an analysis exercise runs on when there
is no live agent to talk to.

## Origins

`ALLOWED_ORIGINS` in [`wrangler.toml`](../worker/wrangler.toml) lists who may call the
Worker's admin API; everyone else gets 403 there. It is the published site only: a local
dev server or `vite preview` still reaches the candidate's endpoints on any localhost port,
but not `/admin/`, so `?admin` works only on the published page.

Previews are served from `https://unimatch-screening.github.io`, listed apart in
`PREVIEW_ORIGINS`. That origin reaches only what a candidate's page calls — `/engine`,
`/agent/token`, `/agent/ws`, `/deepgram-token`, `/deepgram/ws` — and gets 403 on everything under `/admin/`. An Origin
header is easy to forge outside a browser, so this is a second line, not the first: the
first is that preview code runs on an origin that holds no admin session at all.

## Where previews live

Every preview — branch or fork — is published to
[`unimatch-screening/voice-lab-previews`](https://github.com/unimatch-screening/voice-lab-previews)
and served from `https://unimatch-screening.github.io/voice-lab-previews/`. Not from this
repository's `gh-pages`: a page on `unimatch-hiring.github.io` shares IndexedDB with the
admin page, and the admin session kept there (see
[`tokenStore.ts`](../src/lib/tokenStore.ts)) can be decrypted by any script on that origin.
`github.io` is on the Public Suffix List, so another account's Pages are a different site
to the browser, not just a different path.

The workflows push there with a deploy key (`PREVIEWS_DEPLOY_KEY`) that can write that
one repository and nothing else. Preview builds also set `VITE_PREVIEW=1`, which turns
`?admin` into a notice; that is a convenience, since a pull request can rewrite the code
that reads it.

## Branch previews

A branch pushed to this repository is published under
`https://unimatch-screening.github.io/voice-lab-previews/branch/<branch>/`, so a change can be
looked at without merging it. Four live at once; past that the least recently touched are
dropped, because a merged-and-abandoned branch never fires the `delete` event that would
clean it up.

The link finds you rather than the other way round: a comment on the pull request (edited
in place, one per branch), a deployment entry on the branch, and the run's own summary.
Without the deployment GitHub shows a preview nowhere in its interface — it exists, but
only the workflow log knows the address.

Dependabot's branches get no preview: its runs receive no Actions secrets, so there is
no key to publish with.

The site is a branch (`gh-pages`), not an upload, and `main`'s build replaces all of it.

## Fork previews

A pull request from a fork is published under
`https://unimatch-screening.github.io/voice-lab-previews/pr-<N>/`, and the link arrives as
a comment on the pull request (one, edited in place) and as a `fork-preview` deployment
on it. The reviewer opens the link, pastes an access key into the page and talks to it —
nothing to run locally.

Publishing needs a write token, and fork code must never hold one, so the work is split
in two:

- [`preview-pr-build.yml`](../.github/workflows/preview-pr-build.yml) — `pull_request`,
  `contents: read`, no secrets. The only place the fork's code runs. It builds with the
  preview's base path and uploads `dist` plus the pull request number and head sha as an
  artifact. Nothing else leaves it.
- [`preview-pr-deploy.yml`](../.github/workflows/preview-pr-deploy.yml) — `workflow_run`,
  which always runs the copy on `main`, so a pull request cannot edit it. It holds the
  deploy key and runs no project code: no install, no build, nothing from the artifact.

The artifact is treated as hostile, because the fork's run could have uploaded anything:

- the pull request is looked up by the fork's head through the API — for forks
  `workflow_run.pull_requests` is empty — and must still point at the commit that was
  built; the number in the artifact must be digits and match it, or nothing is published;
- unpacking ([`unpack-artifact.py`](../.github/scripts/unpack-artifact.py)) rejects the
  whole artifact on an absolute path, `..`, a symlink, a `.git` entry, anything outside
  `site/`, or more than 5000 files / 200 MB;
- the comment is found by a hidden marker **and** the `github-actions[bot]` author, so a
  comment someone else plants with the marker is ignored.

A pull request opened before the fork preview reached `main` may never get a build: a
`pull_request` run takes its workflows from `refs/pull/<N>/merge`, and until GitHub
recomputes that merge it still sits on the old `main`. Reopening is not a reliable fix —
the event can fire before the recompute. Adding the `preview` label rebuilds the preview
of any fork pull request without closing it and without notifying its author; if even that
starts nothing, open the pull request (or `GET /pulls/<N>`) so GitHub recomputes the
merge, and label it again. A first-time contributor's own pushes still wait for a
maintainer to approve the run, as every workflow here does.

Within an hour of the pull request closing,
[`preview-pr-cleanup.yml`](../.github/workflows/preview-pr-cleanup.yml) deletes its
directory, marks the deployment inactive and edits the comment. It is an hourly sweep
over the `pr-<N>/` directories, asking GitHub whether each pull request is closed, not a
`pull_request_target` run on close: GitHub refuses that trigger on public repositories by
default, and the sweep takes no input from a fork at all.

The three preview workflows share the `previews` concurrency group. Branch previews
(`branch/<name>/`) and fork previews (`pr-<N>/`) prune separately — four of each, oldest
first — and neither touches the other's directories. GitHub keeps only one pending run per
concurrency group, so a cleanup
can occasionally be superseded; the next fork deploy also drops previews of closed pull
requests.

Two things this does not change. Whether a first-time contributor's run waits for
"Approve and run" is the organisation's Actions setting, untouched here. And previews of
different pull requests share one origin. A preview build keeps the pasted interview key
in memory only, so a reload asks for it again and nothing is left in the origin's
IndexedDB for another preview to read; but a preview runs the pull request's own copy of
that code, so a key pasted into a hostile one is still exposed there. Review a fork's
preview with a key issued for that review, and revoke it afterwards.
