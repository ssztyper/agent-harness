# Threat model

What this harness protects against, what it does not, and what you add when you need more. Written after a security
audit of the harness itself (four areas: guard bypasses, secrets and leaks, injection, isolation and CI); every
confirmed finding was fixed with an eval case so it cannot reopen.

## The one fact everything else follows from

Hooks and scripts run **as the same operating-system user as the agent**. An agent with a shell can, in principle,
do anything that user can do: edit a file the hooks read, start a process the hooks never see, write a record a
check trusts. Code in the same account raises the cost of a bad action and makes it visible; it is not a wall.
A wall is a different user, a container or a VM.

## What it is built to stop

| Threat | Stopped by | Strength |
|---|---|---|
| An honest agent that is wrong or in a hurry: pushes, deploys, publishes, posts, sets a secret without asking | `hooks/outward-guard.mjs` (ask or deny before the call), `tools/policy.mjs`, approvals tied to the act, the policy revision and an expiry | strong: these are the normal paths, each rule has an eval and mutation tests prove the evals notice a weakened rule |
| An agent steered by text it read (an issue, a page, a commit, a gathered brief) into a common outward move, including wrapped forms (`sh -c`, `eval`, `$(…)`, `| sh`, aliases) | the same guard: wrappers and unknown network commands ask; MCP tools ask unless their name says read-only; WebFetch with data-shaped URLs asks | good, not complete: a shell has endless spellings; unknown forms ask rather than pass, but a determined rewrite can still find a gap |
| The agent editing its own guards, approvals or edit boundary | `hooks/protect-guard.mjs`: protected paths (hooks, settings, evals, checker scripts, policy, approvals, boundary files, `~/.sealed`) denied for file tools and for recognised Bash writes; settings ask for these paths as a second layer (a maintainer sets `HARNESS_MAINTAINER=1`); guard hooks fail closed | good against accidents and casual steering; a determined agent with a shell can write files by routes no detector sees |
| A secret going to the wrong host | `tools/bound-fetch.mjs`: each secret bound to host and port, no redirects, values masked in errors (raw, base64, URL-encoded) | strong for calls made through it; a secret the agent can read from disk or env is out of its reach |
| A secret landing in git, logs or a phone notification | `.gitignore` lines installed per entry, guard logs store hashes not commands, job notifications carry counts not output, gather redacts key formats | good for the known formats |
| A test that passes on broken code, a check that silently did not run | `tools/redgreen.mjs`, INCOMPLETE apart from FAIL, sealed runs that say "did NOT run" | strong |
| Untrusted input running commands: a cloned repo's MCP config, event ids, file names, generated hook scripts | no server is started from a project config by default, ids validated, shell values single-quoted | strong for the paths audited |

## What it does not stop on its own

- **A determined agent in the same account.** It can rewrite a hook through an unrecognised write, start a
  background process, or read any file the user can. Use a separate user, a container or a VM for agents you do not
  trust, and keep secrets and sealed cases outside what that account can read.
- **Sealed cases and two keys against the Main session.** The wall (`sealed.mjs off`) holds for agents started through
  it. The pinned checker copy and signed key records stop a walled agent from planting code or forging a key; the
  normal Main session runs unwalled and could still forge them. For a real second key, approve on the phone
  (`--phone`) or keep `~/.sealed` under another user.
- **Processes outside the sandbox.** `sandbox-exec` with a deny-path profile cannot stop a walled agent from asking a
  process that runs outside (a tmux server, `launchctl`, `ssh localhost`) to read for it. Another user closes that.
- **Writes the detectors do not recognise.** A script file written in one call and run in a later one, paths built at
  run time, `git apply`, `xargs rm`: the shell has more spellings than any detector.
- **The lab.** Black-box tests run as you on your machine, with an allowlisted environment and a stripped copy; they
  are for agents you build, not for untrusted code or untrusted repos.
- **What your model provider or MCP servers do** outside these files.

## When you need more

1. Run delegated and ambient agents as their own user (no `gh` login, no keys) or in a container that does not mount
   your home, `~/.sealed` or the keys. `node factory/sealed.mjs doctor` refuses a box that holds sealed cases it
   cannot wall off.
2. Give that user only the egress it needs (a firewall or a container network allowlist).
3. Keep deploy and publish keys out of anything an agent can read; let a separate runner act on requests it checks.
4. Protect `main` on the remote, so a push that slips past every check still needs a review.

Report a gap: see [SECURITY.md](../SECURITY.md). Every fix comes with an eval case.
