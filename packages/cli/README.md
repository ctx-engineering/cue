# @ctx-engineering/cue

A generic, multi-harness job queue for coding agents (Claude Code, Codex), built on
[libeam](https://github.com/AlexandruCalinica/libeam). This package ships both binaries:

- `cued`: the daemon (Gateway, Scheduler, JobActors) that runs agent jobs from a `cue.yaml`.
- `cue`: the client (`submit`, `status`, `list`, `cancel`, `logs`, `stats`, `audit`, `keygen`).

```sh
npm install -g @ctx-engineering/cue      # Node >= 22.13
cue --version
cued ./cue.yaml                           # see cue.example.yaml in the repository
```

Configuration, client identity, routing and the job lifecycle are documented in the
[repository README](https://github.com/ctx-engineering/cue#readme).

License: ISC.
