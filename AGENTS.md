# Repository Instructions

Out-of-tree Multica runtime bridge for DeepSeek Harness. This package is
private and ships as a DSH bundle plugin; see `README.md` for runtime
behaviour and profile setup.

## Local Verification (CI Parity)

CI (`.github/workflows/ci.yml`) runs the same two commands on pull requests,
pushes to `main` and `multica-moct`, and manual dispatches. Run them from the
repository root before pushing:

```bash
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` runs, in order:

1. `pnpm typecheck` — `tsc -p tsconfig.json`
2. `pnpm test` — `vitest run`
3. `pnpm build` — `tsc -p tsconfig.build.json`

Notes:

- Use Node 22 (`engines.node`: `^22.19.0 || >=24.0.0`) and the pnpm version
  pinned in `package.json` under `packageManager` (`pnpm@10.28.2`, compatible
  with `lockfileVersion: '9.0'` and `minimumReleaseAgeExclude` in
  `pnpm-workspace.yaml`). `pnpm/action-setup` reads that pin in CI.
- Keep `pnpm-lock.yaml` in sync with `package.json`; CI fails on lockfile
  drift (`--frozen-lockfile`).
- Do not weaken TypeScript strictness or `tsconfig.json` to make checks pass.
- No repository secrets or `DEEPSEEK_API_KEY` are required for install,
  typecheck, test, or build.
