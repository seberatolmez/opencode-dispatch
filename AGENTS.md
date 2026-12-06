# AGENTS.md — opencode-dispatch

> Mode: `greenfield` | Presets: `core-only`

## 1. Project Commands

- Runtime: Node.js `>= 20` + TypeScript (ESM)
- Build: `pnpm build`
- Test: `pnpm test` (`node --test`)
- Typecheck: `pnpm typecheck` (`tsc --noEmit`)
- Spec gate: `openspec validate --all --strict`

## 2. Architecture & Boundaries

- Architecture map: `docs/architecture/overview.md`
- Decisions (ADRs): `docs/decisions/`
- Source of truth for shipped behavior: `openspec/specs/`
- Do not duplicate long documentation here; link to `docs/` instead.
- Never silently expand approved scope or modify unrelated files.

## 3. Change Triage (Tier 0 / Tier 1 / Tier 2)

Choose the lightest process that keeps behavior safe and verifiable:

- **Tier 0 — Trivial / Hotfix** (no contract or spec-level behavior change, localized fix):
  - Skip OpenSpec. Write a failing regression test first (when testable), fix, verify, and open PR.
- **Tier 1 — Small Feature / Behavior-Changing Bugfix**:
  - Use lightweight OpenSpec: `propose` -> `apply` -> `verify-change` -> `archive`.
- **Tier 2 — Major Feature / Safe Refactor / Architecture / Cross-Repo Change**:
  - Full OpenSpec: `explore` -> `propose` -> `design` -> `tasks` -> `apply` -> `verify-change` -> `archive` + ADR in `docs/decisions/`.
  - For pure internal refactors with zero spec change, record `skip_specs: true` in the change's `.openspec.yaml` or establish baseline characterization specs first.

## 4. Engineering Rules & Verification Evidence

- Inspect existing code, tests, and `openspec/specs/` before proposing or editing.
- Prefer small, independently verifiable vertical slices over large batches.
- Never claim completion without fresh verification evidence (actual command + exit status / output observed after the final edit).
- Before archiving any OpenSpec change, run `openspec validate --all --strict` and the `openspec-verify-change` check.

## 5. Global Agent Skills (User-Level)

General engineering practices are expected to be installed globally (keeping this repository clean and agent-agnostic):
- OpenSpec workflows: `openspec-explore`, `openspec-propose`, `openspec-apply-change`, `openspec-verify-change`, `openspec-archive-change`
- Engineering discipline: `test-driven-development`, `incremental-implementation`, `debugging-and-error-recovery`, `doubt-driven-development`, `code-review-and-quality`, `security-and-hardening`
- Early discovery (optional): `idea-refine`, `interview-me`
