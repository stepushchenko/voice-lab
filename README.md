# voice-lab

A voice-agent stand for the interview. You talk to an agent in the browser, and the page
shows the conversation as it happens: what was heard, what the agent answers, and how long
each step took.

Live: https://unimatch-hiring.github.io/voice-lab/

## Running it

```sh
npm ci
npm run dev     # http://localhost:5173
```

`npm test` runs the tests, `npm run build` type-checks and builds.

## The interview key

A conversation needs the key the interviewer gives you (`vibe_…`). Paste it into
**Step 1 — paste your access token** on the page, live or local. The browser keeps it, so
it is pasted once. A key lives a few hours; when it stops working, ask for a new one.

## License

MIT.
