# E: shared sessions in the app

**E-01**

- Pass this desktop's persistent client id and computer name as the viewer.
- As controller, behave as today. As viewer, set xterm to the published size and scale it to fit,
  never above 100%. Keep text selection and scrolling working.
- Separate real user input from xterm's automatic replies. Typing, paste, drop and IME composition
  take control and then send, without losing the first character. Automatic replies from a viewer
  are dropped, as are replies caused by replaying old output.
- Only the controller applies OSC 52 clipboard writes.
- Hidden and background panes neither claim nor resize.
- Show a small bar to viewers: who is typing, and a button to take over. Use `@emdash/ui`.
- With no `controller` support (local or older server), behavior must be exactly as before.

Protect typing latency. Read `docs/engineering/2026-10-terminal-input-lag.md` before changing the
input path.

**E-02** When pasting or dropping an image into a remote terminal, upload it and insert the returned
host path. On failure, show an error and insert nothing. Local terminals are unchanged.

**Done when:** tests cover takeover on first key, dropped viewer replies, scaling, no resize from a
hidden pane, clipboard gating, unchanged local behavior, and upload success and failure.
