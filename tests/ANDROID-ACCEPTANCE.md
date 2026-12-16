# Regression and Android acceptance — v0.8.14 candidate

## Automated gate
Run from the repository root with Node.js 22 or later:

```sh
node tests/run-regression.mjs
```

Expected baseline: 16 suites, at least 590 checks. Any nonzero exit, missing required suite, mismatched version, syntax error, or timeout is a failed gate. These suites run with simulated host dependencies, not a live model or Android runtime. They are not evidence of Android compatibility.

For the browser suites, use local Playwright and Chrome. Skip the `chrome` argument when using Playwright's bundled Chromium.

```sh
node tests/browser-stream-smoke.mjs chrome
node tests/browser-parallel-live.mjs chrome
node tests/browser-chat-tools.mjs chrome
node tests/browser-pending-review.mjs chrome
```

## Real host acceptance (not yet performed)
Use a separate test installation or disposable test chats with ordinary neutral prompts. Keep the actual model/connection settings consistent, and use the same prompt per paired trial. Do not alter safety settings, request payloads, or provider responses. Do not use personal conversation content. Preserve genuine provider error and refusal outcomes.

1. One foreground chat: establish the baseline, including native displayed and persisted results.
2. One request and an idle-chat switch: separates navigation from request concurrency.
3. Two and three simultaneous ordinary requests: records transport and storage outcomes by task.
4. User explicitly stops a single ordinary request: verify cancellation is honored and other task records are unaffected.
5. Reopen a completed test chat: verify a stored message is not duplicated and panel status agrees with verified storage.
6. Repeat with a simulated readback failure in the existing test suite; do not damage production chat storage.

7. With no active generations, verify the four world book sources, a per-chat addition, and a local pause. Reopen a second test chat and check its own sources. Test import and editing on a disposable book only.
8. For a completed late swipe, leave and reopen the same chat. Verify the final branch and earlier branches are unchanged. If an older pending task asks for branch confirmation, verify the time and branch before confirming. Expect a fresh read and no new generation or chat write. Keep ambiguous records pending.

## Evidence per trial
Record app/extension versions, test case, anonymous task ID, optional host trace ID, transport events, HTTP status, recognized finish reasons, whether a native message was shown, whether its matching stored record was read back, and the final panel label. Do not include prompt, reply text, credentials, or raw request/response payload. Keep unknown outcomes unknown.

## Stop conditions
If a trial creates an unexpected new model request, loses a stored message, duplicates a message, ignores explicit cancellation, or crosses chat ownership, stop the trial. Preserve the evidence and keep the baseline branch available. A refusal, tool-call-only result, or provider failure is not a successful text completion.

## Release gate
- Automated gate passed on the exact candidate commit.
- Real Android trials performed and documented with neutral data.
- No false success or false failure in verified results, no duplicate requests or stored messages, no cross-chat writes.
- Report failures separately by provider, transport, rendering, and persistence; never treat unknown outcomes as success.
- Main branch unchanged until acceptance is reviewed.

Status: source/simulated checks passed; real Android acceptance pending.
