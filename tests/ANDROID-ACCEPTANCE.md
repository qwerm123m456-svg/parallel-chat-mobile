# Regression and Android acceptance — v0.8.17 candidate

## Automated gate
Run from the repository root with Node.js 22 or later:

```sh
node tests/run-regression.mjs
```

The baseline is 17 suites with at least 894 checks. Any nonzero exit, missing required suite, mismatched version, syntax error, or timeout is a failed gate. These suites use simulated host dependencies. Android compatibility requires separate device testing.

For the browser suites, use local Playwright and Chrome. Skip the `chrome` argument when using Playwright's bundled Chromium.

```sh
node tests/browser-stream-smoke.mjs chrome
node tests/browser-parallel-live.mjs chrome
node tests/browser-chat-tools.mjs chrome
node tests/browser-pending-review.mjs chrome
node tests/browser-stream-review.mjs chrome
node tests/browser-stable-fold.mjs chrome
```

With the original 0.8.14 commit available locally, add `--measure-814` to the stream review command to measure two idle ticks against that release. The stream review suite counts attribute mutations and geometry reads inside the launcher and badge. It also verifies synthetic load bursts, local storage failures, saved drafts, stale clicks, and manual release. These checks measure DOM work in Chrome. They cannot establish why a particular Android frame moved.

## Scrolling and duplicate cards

The stable fold suite uses offline weather cards and the actual plugin code. Its synthetic renderer can detach a frame when its wrapper reaches zero height and mount it again when revealed. To compare the three control cases in a Git checkout that includes the 0.8.15 blobs, run the following command.

~~~sh
node tests/browser-stable-fold.mjs chrome --measure-815
~~~

Measure a surviving line's position in the viewport. A change in scrollTop is expected when copies above the line collapse. Look for repeated reloads and movement of the line itself. Also check a long flex layout with five pairs, an oversized final copy, intermittent loading, touch hold and cancellation, inertial scrolling, a tap in the surviving frame, a helper that goes invisible, forced removal, disabled state, chat changes and teardown. This model tests a possible feedback loop. It cannot identify the renderer responsible on a phone.

To repeat the 0.8.16 comparison using the original Git commit, run the following command in a checkout containing that commit.

~~~sh
node tests/browser-stable-fold.mjs chrome --measure-816
~~~

The offline fixture parks one or both frames using measured, inert placeholders, then recreates them. It also tests a replacement during touch, late panel contents, a changed payload with identical labels, a missing stylesheet and five repeated nested releases. The strict matching and loop guard must remain in effect. In the full-message removal case the host provides no spacer. Compare its movement against the disabled control and report any remaining displacement separately, even when the card folds again.

### Android check for this change (pending)

1. Wait for generation, saving and pending replay to finish. Save any drafts. Update the existing single-page extension once and confirm version 0.8.17. Keep the theme and other renderers unchanged.
2. Use the same already saved message throughout. Compare folding off and on. Upgrades preserve a manually disabled switch. No generation, new chat, or model call is needed for the scroll check.
3. Drag slowly, hold a finger down, then flick up and down for 10 seconds. Wait another 5 seconds. Watch the same line for reversals, blank frames, and a changing scroll thumb. At the chat end check for empty space after the last message. Only try controls with known local, non-sending actions.
4. Take both cards fully offscreen and return to the same message. Allow five seconds to settle. Repeat twice. Check the summary beneath the switch for missing styles, a mismatch, an unreadable frame, a placeholder or a paused pair. Record only the timestamp and that line.
5. Switch to another idle chat and back. A stable matching pair should leave one usable copy. An unstable pair may remain expanded. Record the time and changes in cards.folded, cards.paused, cards.changes and cards.frameLoads. Stop and disable folding if the loop returns. Do not share messages, credentials or raw chat dumps.

## Other real host acceptance (not yet performed)
Use a separate test installation or disposable test chats with ordinary neutral prompts. Keep the actual model/connection settings consistent, and use the same prompt per paired trial. Do not alter safety settings, request payloads, or provider responses. Do not use personal conversation content. Preserve genuine provider error and refusal outcomes.

1. One foreground chat: establish the baseline, including native displayed and persisted results.
2. One request and an idle-chat switch: separates navigation from request concurrency.
3. Two and three simultaneous ordinary requests: records transport and storage outcomes by task.
4. User explicitly stops a single ordinary request: verify cancellation is honored and other task records are unaffected.
5. Reopen a completed test chat: verify a stored message is not duplicated and panel status agrees with verified storage.
6. Repeat with a simulated readback failure in the existing test suite; do not damage production chat storage.

7. With no active generations, verify the four world book sources, a per-chat addition, and a local pause. Reopen a second test chat and check its own sources. Test import and editing on a disposable book only.
8. For a completed late swipe, leave and reopen the same chat. Verify the final branch and earlier branches are unchanged. If an older pending task asks for branch confirmation, verify the time and branch before confirming. Expect a fresh read and no new generation or chat write. Keep ambiguous records pending.
9. On a test chat with a naturally occurring incomplete stream, verify the panel does not show a completed reply. A missing finish reason must stay distinct from an explicit refusal. Do not resend refused requests. Test injected failures only in the offline suites.
10. Compare the displayed and saved message for any structured result. Count a structured field only as evidence of receipt. Do not execute any tool calls. Use the same task and chat identity for the entire check.
11. In a disposable test chat, try to send a new draft with a retained failed job. Check that the correct controls open. Cancel once, then confirm release only when the test fragment can be discarded. Check the draft and all branches, including after leaving the app and returning. No automatic request should occur.
12. Compare the expanded and docked launcher at rest, while scrolling and during generation. Check badge positions on rotation. If a repeated frame load is visible, collect the timestamp, frame category, local message index and counter deltas. Avoid sharing private screenshots.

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
