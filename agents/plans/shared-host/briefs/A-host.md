# A: host service, packaging and setup

**A-01 Install root.** `apps/workspace-server/install.sh` uses `$HOME/.emdash/workspace-server`; the
desktop's `layout.ts` expects `$HOME/.ninebrains/workspace-server`. Fix the script, its test, and
the default socket in `src/daemon/paths.ts`. Add a test that reads both roots and fails if they
diverge.

**A-02 Service.** Add `emdash-workspace-server service install|uninstall|status`.

- Write `~/.config/systemd/user/ninebrains-workspace-server.service`, running the `current`
  launcher with `serve --socket <absolute path>`, `KillMode=process`, `Restart=on-failure`, and 143
  as a success status. Enable lingering; if that needs privileges, print the exact command.
- `start`, `stop` and `status` delegate to `systemctl --user` when the unit is installed.
- Refuse clearly where systemd is absent. Quote paths safely in the unit file.

**A-03 Publishing.** Add a manual workflow that builds linux-x64 and linux-arm64 and publishes
GitHub Releases at tags `workspace-server/<version>` and `workspace-server/channels/<channel>`,
matching the URLs in `installer.ts`. Never mark them "Latest": the desktop updater reads
`/releases/latest`. Upload the version first and the channel pointer last. Pin actions to SHAs. The
old workflow is at `git show ef9d44108^:.github/workflows/release-workspace-server.yml`. **Do not
run it.**

**A-04 Setup.** Under `apps/workspace-server/host-setup/`:

- `setup-wsl.sh`: check systemd, install `tmux` and `openssh-server`, install the service from a
  published version **or a local tarball**, and print a checklist for Tailscale and agent logins.
- `setup-windows.ps1`: register the keep-alive scheduled task for a named distro, report sleep
  settings, change them only with `-DisableSleep`, and support `-Uninstall`.
- Both are safe to run twice and have a dry-run mode. Document them in `docs/zephyr-host.md`.

**Testing.** This machine has a stopped `Ubuntu-24.04` WSL distro. You may start it and use a
throwaway `HOME` under its `/tmp` to build and run the server. Do not install system packages,
change `.wslconfig`, register scheduled tasks, alter its real home, or shut WSL down globally.

**Done when:** a locally built linux-x64 artifact installs into a temp home with the real script,
starts, answers `health`, and stops; unit text is tested; setup scripts pass their dry runs.
