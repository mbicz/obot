# Voice experiments: full-duplex, barge-in, my turn interrupts

Goal: an owner can talk to the room, hear a spoken answer, and interrupt it by
speaking. The interrupt must stop playback immediately, cancel the model turn,
and keep one durable transcript. No duplicate reply, no "wait for the assistant
to finish" turn-taking.

This is a queue of experiments, not a shipped feature.

## What "my turn interrupts" means

- The microphone stays open while the assistant speaks.
- Local or server VAD detects owner speech.
- On speech start: stop TTS playback, send `interrupt` to the model session, and
  mark the current turn as cancelled.
- The owner's speech becomes the next turn; the partial assistant transcript is
  persisted once.
- Acceptance: playback stops within 300 ms of speech start; the cancelled turn
  emits no completion; the next reply starts from the owner's correction.

## Experiments, in order

### E1. OpenAI Realtime API over WebRTC

- Transport: WebRTC audio in/out; server VAD with `create_response` and
  `interrupt_response`.
- Measure: speech-start → audio-stop latency, cost/minute, transcript quality.
- Barge-in is native: the server cancels the response when the owner speaks.
- Risks: account/region, cost, vendor lock-in, audio device permissions in
  Electron.
- Test without network: replay recorded PCM fixtures into a fake realtime
  adapter; assert the adapter sends `response.cancel` on VAD start and emits one
  cancelled turn.

### E2. Gemini Live API

- Transport: WebSocket audio frames; interruption supported.
- Compare latency and transcript quality against E1.
- Same `VoiceSession` port and fixture tests.

### E3. Local full-duplex

- Whisper.cpp (or faster-whisper) for STT, Silero VAD, Piper/Kokoro for TTS.
- Runs offline; no per-minute cost; higher CPU.
- Barge-in is ours: VAD stops playback and aborts the inference turn.
- Best fit for the self-hosted story; slower on laptops.

### E4. Telephony

- Twilio Media Streams (or similar) bridged to the same session.
- Useful for "call the bot" workflows; adds a provider and latency budget.

### E5. Subscription voice is not an API

A ChatGPT/Grok consumer subscription's voice mode is a product surface, not a
server API. Do not build on it. Use a realtime API, a local stack, or a provider
that exposes a live session contract.

## Port shape

```ts
export interface VoiceSession {
  start(input: { workspace: WorkspaceId; room: RoomId; agent: AgentId }): Promise<void>;
  /** Push microphone frames; the adapter owns resampling. */
  audio(frame: Uint8Array): void;
  /** Owner speech detected; stop playback and cancel the model turn. */
  interrupt(): Promise<void>;
  stop(): Promise<void>;
}
```

Events map onto the existing ledger:

- owner speech → `chat.owner` entry
- assistant speech → `chat.agent` entry with the partial transcript
- cancel → `chat.round` closes with the cancelled turn
- interruption → `chat/turnCancelled` on AHP

The voice adapter is a runtime choice, not a new source: it produces the same
chat turns the room already persists.

## Deterministic tests

- VAD fixture: speech frames trigger `interrupt`, silence does not.
- Cancel: `interrupt` while a turn is live emits one cancelled turn and no
  completion.
- Transcript: a cancelled turn persists the partial once, not twice.
- Playback: a fake audio sink records `stop` before the next frame.
- No network, no model: fixtures and a fake adapter only.

## Queue

| Order | Experiment | Why |
|---|---|---|
| 1 | E1 Realtime WebRTC spike | Fastest path to real barge-in |
| 2 | Local E3 spike | Proves the offline/self-hosted story |
| 3 | Adapter tests + `VoiceSession` port | Makes voice a runtime, not a fork |
| 4 | E2 Gemini comparison | Price/latency fallback |
| 5 | E4 telephony | Only if a design partner asks |
