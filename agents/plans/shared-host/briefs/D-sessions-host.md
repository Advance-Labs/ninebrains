# D: shared sessions on the host

Read `agents/risky-areas/pty.md` first.

**D-01** Publish the actual size: today each output chunk republishes the spawn size in both
runtimes. Use `terminalSessionKey` for sessions, dev servers and logs. Switch tmux identities as in
contracts section 4, including finding pre-upgrade sessions and the `killTmuxSessions` path. Add a
per-key mutex so two simultaneous starts yield one process. A viewer attached across a shell restart
must receive the new output.

**D-02** Implement control with `decideResize`, `takeControl`, and `controller` in published state.
Starting a session with a viewer makes it the controller; attaching does not steal control. Control
survives an agent respawn.

**D-03** On the server only, shells must outlive their last viewer until explicitly killed. Keep the
desktop's local behavior. Persist the hook server's port and token under the state directory with
mode `0600`; if the port is taken, use a new one and log it without the token. Implement the upload
procedure: server-chosen filename, image types only, size limit, confined directory, cleanup with
the session.

**D-04** In ACP, attaching to an existing session must not replace its model, mode or effort.

**Done when:** tests cover each item, plus late join replaying earlier output, two viewers with
different sizes producing one final size, and an old client without a viewer id.
