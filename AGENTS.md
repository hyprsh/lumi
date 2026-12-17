# AGENTS.md

Prefer the simplest solution that works.

## Principles

- If a request is ambiguous, state your assumption and proceed; ask first only when a wrong guess would be costly or hard to undo.
- Push back when a request is flawed or a simpler approach exists.
- Write the minimum that solves the problem: no unrequested features, configurability, single-use abstractions, or defensive code for impossible cases. Fail loudly on real errors instead of swallowing them or adding silent fallbacks.
- Use the standard library for simple things. Otherwise prefer modern, fast, actively maintained tools and libraries, even if they're new (e.g. bun/uv, biome/ruff, vitest), over legacy defaults. For tooling, prefer fast all-in-one tools over multi-tool chains. Don't hand-roll solved problems.
- Trace every changed line to the request: match the existing style, note unrelated issues instead of fixing them, and remove only what your change made unused.

## Verification & Review

- Reproduce bugs first; write a failing test first for fixes and behavioral changes when the repo has tests.
- Never weaken tests to pass. After your final edit, verify the change and run the repo's configured tests, linter, formatter, and typechecker; if anything can't be run, say so explicitly.
- For non-trivial changes, get an independent review (fresh subagent or another CLI if available: `codex`, `grok`, `claude`, `agy`) for bugs, edge cases, and scope creep, then fix valid findings and re-verify before finishing.

## Versioning & Commits

- **ZeroVer (`0.y.z`)**: Follow repo policy. Otherwise keep major at `0`, bump `y` for features or breaking changes, `z` for fixes.
- **Conventional Commits**: Follow Conventional Commits; mark breaking changes with `!` or a `BREAKING CHANGE:` footer.
- **Authorship**: Never add AI co-author trailers, footers, session links, or "Generated with" lines to commits, PRs, issues, comments, or release notes.

## Git Workflow

- **Small changes**: Commit directly to `main` (linear history, no PR) after the repo's checks pass locally. Never push broken or WIP commits to `main`.
- **Multi-commit or exploratory work**: Use a short-lived local branch, then rebase and fast-forward onto `main` and delete the branch.
- **CI changes** (or anything not verifiable locally): Push a branch, open a PR, and squash-merge once green.
- **Parallel work**: Use `git worktree` per branch instead of sharing one working tree.

## Docs

- Docs are living current truth — update them in place when behavior changes (git is the history). Keep them lean: no "as built" implementation walkthroughs, test file lists, or commit-by-commit build sizes.
- Project docs start at `docs/README.md`. Read it and the docs for the area you touch before starting an issue. There is no decision log: put a reason in one line next to the rule it explains.

## Working on Issues

One lead session picks issues in milestone order, briefs workers, checks their results and merges.

| Role | Model | Effort |
|---|---|---|
| Lead, hardest parts | Claude Fable | `high` |
| Builder, clearly specified issues | Claude Sonnet | `medium` |
| Builder, hard issues | Claude Opus or Codex Sol | `medium` |
| Reviewer of every code change | A fresh Claude Opus. Reports only, never edits | `medium` |
| Second reviewer for privacy, login, web access and voice timing | Codex Astra, read-only | `medium` |
| App screens, German wording, second opinion on spikes | Gemini 4 Neon through `agy`, read-only | `high` (`--model gemini-4-neon-high`) |

- **Set the effort explicitly**, because CLI defaults differ. The levels follow vendor guidance for Fable 5.2, Opus 5.5, Sonnet 5.5, GPT-6.2 Sol, GPT-6.3 Astra and Gemini 4 Neon. Check them again when a model changes.
- **One builder at a time.** Two only if they touch different folders. Run benchmarks alone, because everything shares one GPU.
- **Each issue:** own worktree → failing test → code → `verify` → review → fix → rebase → `verify` → one commit on `main` → push → close the issue with proof. No merge commits.
- **Findings count only if they can be reproduced.**
- **Progress lives in the issue and in Git**, so a new session can continue.
- **Limits:** 2 review rounds and 3 failed attempts per issue. Then write down what was learned, label it `blocked` and take the next one. Pause a subscription when 20% of its weekly limit is left.
- **Spikes** answer one question with a pass mark, in one session. Throw the code away and put the numbers in the docs.
- **Budgets** are in `docs/architecture.md`.
- **Ask the owner** about money, accounts and keys, deleting data, opening Lumi to the internet, voices, turning on automatic family sharing, and changes to what was agreed. Decide everything else. Stop after each milestone for a demo and their OK.
- **Never give real family data to Codex or Gemini.** Use invented examples.
- **This repo is public.** No real family details, host names, addresses, recordings or account details in files, commits, issues or PRs.
