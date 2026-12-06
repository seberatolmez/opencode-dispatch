# Tasks

## 1. TypeScript Package & Test Setup

- [x] 1.1 Initialize `package.json` (`"type": "module"`, `ocd` and `opencode-dispatch` bin entries, `yaml` and `zod` runtime deps, `typescript` and `@types/node` devDeps) and `tsconfig.json` (`NodeNext`, strict mode, `outDir: dist`); verify `pnpm install` and `pnpm typecheck` succeed.
- [x] 1.2 Add `.gitignore` (ignoring `node_modules/`, `dist/`, `.dispatch/`), minimal `README.md` skeleton, and placeholder smoke test so `pnpm build` and `pnpm test` (`node --test`) pass on an empty repo.

## 2. Task Specification Parser & Pre-Flight Validator (`task-spec`)

- [x] 2.1 Implement YAML-frontmatter Markdown extraction and `zod` validation in `src/spec.ts` (required `repo`, `base`, `branch`, `model` as `providerID/modelID`, non-empty prompt body; defaults for `timeoutSeconds=900` and `verify=[]`); verify unit tests in `tests/spec.test.mjs` cover valid parsing, missing fields, malformed `model`, and empty prompt body.
- [x] 2.2 Implement git pre-flight checks in `src/spec.ts` (verify `repo` exists and is a git repo, `base` resolves via `git rev-parse`, and `branch` is not `main`/`master`); verify `tests/spec.test.mjs` proves failures happen before any run directory or worktree is created.

## 3. Run State Store (`review-packet` storage)

- [x] 3.1 Implement atomic `state.json` persistence, run ID generation, `events.jsonl` append, and newest-first run listing in `src/store.ts` targeting `~/.local/state/opencode-dispatch` (overridable via `--state-dir` / `OPENCODE_DISPATCH_STATE_DIR`); verify unit tests in `tests/store.test.mjs` pass against a temp state directory.

## 4. Isolated Worktree Sandbox (`worktree-sandbox`)

- [x] 4.1 Implement `createWorktree`, `removeWorktree`, and git evidence collection (`log <base>..HEAD`, `diff --stat <base>..HEAD`, `status --short`) in `src/worktree.ts` with `extensions.worktreeConfig` + worktree-local `core.hooksPath` `pre-push` deny hook; verify integration tests in `tests/worktree.test.mjs` against a real temporary git repo confirm primary checkout stays untouched and `git push` inside the worktree exits non-zero while primary checkout hooks remain unaffected.
- [x] 4.2 Implement `--delete-branch` option in `removeWorktree` and verify `tests/worktree.test.mjs` asserts branch preservation by default and deletion only when `--delete-branch` is passed.

## 5. OpenCode HTTP + SSE Runner (`opencode-session-runner`)

- [x] 5.1 Smoke-probe the live local OpenCode server (`opencode service status`) for exact `Permission.Rule` matching behavior on `POST /api/session`, and implement server URL resolution (`--server` -> `OPENCODE_SERVER_URL` -> `opencode service status`) plus typed HTTP helpers in `src/opencode.ts`; verify unit tests in `tests/opencode.test.mjs` pass against a local `node:http` mock server.
- [x] 5.2 Implement SSE stream subscription (`GET /api/event`), session event filtering to `events.jsonl`, terminal event handling (`session.execution.*`, `session.idle`), `/api/session/active` reconciliation on EOF, `permission.asked` auto-deny + `blocked_on_permission` transition, and `timeoutSeconds` / `interrupt` handling in `src/opencode.ts`; verify mock HTTP+SSE tests in `tests/opencode.test.mjs` cover clean completion, stream EOF reconciliation, permission deadlock, and timeout interruption.

## 6. Independent Verification Gate (`verify-gate`)

- [x] 6.1 Implement sequential shell command execution (`verify[]`) inside the worktree in `src/verify.ts` recording exit codes, duration ms, bounded stdout/stderr tails, `verify.json`, and step logs (stopping on first failure by default, supporting `--continue-on-error` and `--force-verify`); verify unit tests in `tests/verify.test.mjs` cover passing commands, failing commands, empty verify lists (`skipped`), and skipping on non-clean worker states.

## 7. Review Packet Renderer & CLI Subcommands (`review-packet`)

- [x] 7.1 Implement `review-packet.md` rendering and JSON packet assembly in `src/packet.ts` combining `state.json`, git evidence, `verify.json`, and the worker's final assistant reply (`GET /api/session/{id}/message`); verify unit tests in `tests/packet.test.mjs` validate both Markdown and JSON outputs.
- [x] 7.2 Implement CLI subcommands (`run` with `--detach` and `--json`, `status`, `wait`, `collect`, `cancel`, `clean`) in `src/cli.ts`; verify CLI tests in `tests/cli.test.mjs` cover detached launch + `wait` + `collect`, `status` listing, `cancel` interrupt, and `clean`.
- [x] 7.3 Document installation, `task.md` schema, worker safety guarantees, and CLI examples in `README.md`, and verify documented flags match `ocd --help` output.

## 8. End-to-End Verification & Spec Gate

- [x] 8.1 Run an end-to-end integration test combining real temp git worktree + mock OpenCode HTTP/SSE server + real `verify[]` command execution (`run`, `wait`, `collect --json`, `clean`) and verify all tests (`pnpm typecheck && pnpm build && pnpm test`) pass cleanly.
- [x] 8.2 Run `openspec validate --all --strict` and verify zero validation errors across all specs and change artifacts.

## Workflow follow-up

- Create ADR in `docs/decisions/` capturing why direct OpenCode v2 HTTP+SSE and `extensions.worktreeConfig` were chosen over `opencode run` subprocesses and `@opencode/sdk`.
- Run `openspec-verify-change` and archive `core-dispatch-runner` once implementation and tests are complete.
