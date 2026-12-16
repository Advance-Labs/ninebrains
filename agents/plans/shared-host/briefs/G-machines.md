# G: machines and SSH trust

Read `agents/risky-areas/ssh.md` first.

**G-01 Host keys.** Nothing verifies SSH host keys today. Remember the key on first successful
connection and refuse to connect when it changes. Cover every connection path, including connection
tests and each ProxyJump hop. Show the SHA-256 fingerprint. After a mismatch, the user must remove
the old key deliberately. Do not log keys in full.

Store by host and port, not by connection id. Existing connections record their key on next
connect. Avoid a database migration: lane C owns the schema, so use an existing key-value store.

Also fix key paths beginning with `~` when `HOME` is unset, as is common on Windows.

**G-02 Machines UI.** On the machine page, show how many other computers are connected. Warn before
Stop, Restart and Update when there are any, and say what survives. Suggest turning tmux on for the
host when it is off. Explain that a Windows SSH target needs WSL, and link to the setup guide.

**Done when:** tests cover first use, match, mismatch, jump hosts, `~` expansion without `HOME`, and
the warning with zero, one and unknown client counts.
