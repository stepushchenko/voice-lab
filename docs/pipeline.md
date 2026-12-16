# Pipeline

The conversation runs on [ElevenLabs
Agents](https://elevenlabs.io/docs/agents-platform/overview) via
[`@elevenlabs/client`](https://www.npmjs.com/package/@elevenlabs/client) — [SDK
reference](https://elevenlabs.io/docs/agents-platform/libraries/java-script). We do not own the
steps; we own their presentation. [`agentSession.ts`](../src/lib/pipeline/agentSession.ts)
translates SDK events into the stage stream the scene draws.

## Connection

1. The page posts its interview key to `POST /agent/token` on the Worker and gets back
   `wss://<worker>/agent/ws?ticket=…` — a ticket signed by the Worker, valid for a minute.
2. The SDK opens that URL as `signedUrl` over `websocket`.
3. The Worker checks the ticket and opens its own socket to ElevenLabs with the agent id
   (`ELEVENLABS_AGENT_ID`, a Worker secret) and the one Origin the agent allows, then relays
   frames and close codes both ways. A `3000` or `1008` from the agent reaches the page as is.

The agent id never reaches the browser, so knowing the repository is not enough to start a
conversation. LiveKit/WebRTC is not an option: the agent rejects it with `3000`.

## Stage mapping

| Stage | Opened by | Closed by |
|---|---|---|
| `capture` | `onModeChange` → `listening` | next mode change |
| `vad` | `onVadScore` crossing 0.5 | score dropping back |
| `stt` | `onAsrInitiationMetadata` | `onMessage` with `source: "user"` |
| `llm` | `onMessage` with `source: "user"` | first `onAudio` |
| `tts` | first `onAudio` | mode leaving `speaking` |
| `playback` | `onModeChange` → `speaking` | next mode change |

`Mode` has only two values — `speaking` and `listening` — so `llm` cannot come from a mode
change and is bracketed between the transcript and the first audio frame. Mode changes drive
one stage at a time; `vad`, `stt`, `llm` and `tts` overlap them and are tracked as lanes. Recognition runs while the agent still listens, and synthesis runs
while it already speaks, so a single "current stage" slot cannot express both.

A lane draws only if the agent is configured to send the event that opens it. `client_events`
lives on the agent, not in this repo and not in anything the client can override, so `vad`
and `stt` go permanently blank when `vad_score` and `asr_initiation_metadata` are missing
from it — with no error anywhere. A dead lane is a question about the agent first and about
this code second.

## Turn boundaries

Returning to `listening` ends a turn: metrics are reported and a fresh turn starts. Stage
durations come from the time between the events, not from anything the SDK reports.

## Ending

`onDisconnect` reports who ended it — `user`, `agent` or `error`. All three must close the
open lanes, or a stage stays open forever behind a dead socket.

## Why not our own pipeline

An earlier version ran capture → VAD → STT → LLM → TTS → playback by hand. Three defects
were structural rather than fixable:

- The microphone heard the agent through the speakers. Browser echo cancellation only
  covers audio from the same context, and playback had its own, so every reply read as
  user speech and cut itself off.
- An energy threshold cannot separate a voice from a barking dog. Silero VAD answers that
  question, but the package is CommonJS and its onnxruntime fetches wasm at runtime, which
  Vite serves with a `?import` suffix it then refuses.
- Chunks arriving after the queue drained were scheduled at "now", leaving audible gaps.

Agents solves all three at the source: input and output share one audio context, the
detector is theirs, playback is theirs.

## Who decides the role

The prompt the agent answers with is not the one configured in the ElevenLabs dashboard:
`src/lib/persona.ts` overrides it in the handshake (`conversation_initiation_client_data`).
Two consequences. It applies **once, at session start** — a running conversation keeps the
role it opened with, so switching roles means a new session. And the agent must permit the
override: with it disallowed the server closes the connection instead of ignoring the
field, which reaches the page as a dropped conversation rather than an error about prompts.

## Backup engine: Deepgram

When ElevenLabs is down, a key can be switched to [Deepgram's Voice Agent
API](https://developers.deepgram.com/docs/voice-agent) in the admin page.
[`deepgramSession.ts`](../src/lib/pipeline/deepgramSession.ts) implements the same
`VoiceSession` as `agentSession.ts`, so the page does not know which one it runs.

What differs, and why the page says so:

- One WebSocket carries everything: `Settings` after `Welcome`, microphone PCM after
  `SettingsApplied`, agent PCM back. There is no SDK; capture and playback are ours
  ([`deepgramAudio.ts`](../src/lib/pipeline/deepgramAudio.ts)), on one `AudioContext` for
  the echo reason above.
- The socket is the Worker's (`/deepgram/ws?ticket=…`), which holds the API key and relays to
  Deepgram. The role and the functions go in `Settings`; the models the page names there are
  replaced by the Worker's, and `UpdateSpeak`/`UpdateThink` end the call. Functions run in the page:
  `FunctionCallRequest` → `FunctionCallResponse` with the same `id`, and nothing for a
  call named in `FunctionCallCancelled`.
- `sendText` and `injectAgentMessage` map to `InjectUserMessage` and `InjectAgentMessage`.
- `UserStartedSpeaking` is the barge-in signal: queued agent audio is dropped. A reply ends
  when local playback drains, not at `AgentAudioDone`, which only means the last chunk left
  the server.
- Aura voices are English-only, hence the notice on the page.

| Stage | Opened by | Closed by |
|---|---|---|
| `capture` | `SettingsApplied`, `UserStartedSpeaking`, playback draining | next stage |
| `stt` | `UserStartedSpeaking` | user `ConversationText` |
| `llm` | user `ConversationText` | first agent audio |
| `tts` | first agent audio | `AgentAudioDone` or barge-in |
| `playback` | first agent audio | playback draining or barge-in |

There is no speech-probability event, so `vad` stays blank on this engine.
