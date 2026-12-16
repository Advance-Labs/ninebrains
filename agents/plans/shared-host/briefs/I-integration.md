# I: integration

**I-01** Build a harness that starts one real workspace server in a temp directory and connects two
independent clients, each with its own database and viewer id. Use the production sync, gateway and
operation code. It should run on Linux; skip with a clear message where Unix sockets or tmux are
missing. WSL on this machine may be used under the same limits as lane A.

**I-02** Automate X1–X12 from [`02-execution.md`](../02-execution.md). Fix what fails, in any lane's
files. A scenario that cannot be automated is reported as untested, never as passing.

Then run the full merge gate and report every failure with whether it also fails on `main`.
