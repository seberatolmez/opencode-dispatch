# Spec Delta: task-spec

## Purpose

Defines the declarative YAML-frontmatter Markdown task specification format and pre-flight validation contract executed before any filesystem or OpenCode API side effects occur.

## ADDED Requirements

### Requirement: Declarative task specification schema
The CLI SHALL parse a task specification file composed of `---`-delimited YAML frontmatter and a non-empty Markdown prompt body. Frontmatter MUST define `repo`, `base`, `branch`, and `model` (`<providerID>/<modelID>`). Optional fields MAY define `title`, `agent`, `timeoutSeconds` (default `900`), `verify`, `serverUrl`, `denyShell`, and `allowShell`.

#### Scenario: Valid task specification is parsed with defaults
- **WHEN** a user supplies a `task.md` containing valid `repo`, `base`, `branch`, `model` (`providerID/modelID`), and a non-empty Markdown prompt body while omitting optional fields
- **THEN** the parser SHALL return the normalized specification with `timeoutSeconds` set to `900`, `verify` set to an empty list, and built-in shell denials intact

#### Scenario: Model identifier without provider prefix is rejected
- **WHEN** a task specification defines `model` without a `<providerID>/<modelID>` slash separator or with empty provider or model segments
- **THEN** validation SHALL fail with a non-zero exit status and a diagnostic naming `model` before creating any worktree or session

### Requirement: Pre-flight safety and repository validation
Before creating a worktree, persisting run state, or contacting the OpenCode server, the CLI MUST verify that `repo` exists and is a git repository, that `base` resolves to a valid git commit/ref inside `repo`, and that `branch` is neither `main` nor `master`.

#### Scenario: Missing required frontmatter or empty prompt body fails before side effects
- **WHEN** a task specification is missing `branch` or has an empty Markdown prompt body
- **THEN** the CLI SHALL exit non-zero with a clear validation error and SHALL NOT create a run directory, worktree, or OpenCode session

#### Scenario: Protected target branch is rejected
- **WHEN** a task specification sets `branch` to `main` or `master`
- **THEN** pre-flight validation SHALL reject the specification with a non-zero exit status explaining that dispatching directly onto protected branches is prohibited

#### Scenario: Non-git or unknown base ref is rejected
- **WHEN** `repo` is not a git repository or `base` does not resolve to an existing ref in `repo`
- **THEN** pre-flight validation SHALL fail with a non-zero exit status and perform no filesystem mutations inside `repo`
