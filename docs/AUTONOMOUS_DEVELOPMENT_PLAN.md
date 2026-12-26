# Autonomous Development Plan

## How work flows
1. **Pick** the next item: open high/critical defects first, then the backlog below in order.
2. **Plan** (tech-lead): split into tasks with one owner agent each; note them in the defect register or this file.
3. **Build** in parallel where files don't overlap (separate worktrees); serialize migrations.
4. **Gate** locally: the commands in `CLAUDE.md` → Quality gate.
5. **Push** to `claude/project-thread-qnj5ra`. GitHub Actions re-runs the gate, deploys to Render DEV by commit id, checks the live commit and runs smoke tests.
6. **Verify** (qa-engineer, not the author): DEV checks through the connectors and the smoke job; phone checks only by the owner.
7. **Record**: matrix, defect register, release readiness, layer report.

## Failure handling and limits
- CI failure → one GitHub issue per branch labelled `ci-failure` (comments added on repeat failures, never duplicates). The next Claude session reads it, assigns the specialist, reproduces, fixes with a regression test.
- Deploy: max 2 attempts per commit, ~12 minutes each, then stop and record a defect.
- Fix loop: max 3 fix attempts per defect in one session before escalating to the owner with evidence.
- Concurrency: one CI run per branch (newer push cancels older); one DEV deploy at a time (never cancelled midway).
- Every job has a timeout (5–25 minutes). Workflows never push code, so CI cannot trigger itself.
- Spend: EAS builds only on `[eas-build]` commits; no paid service is added without approval.

## Resuming without a live chat
Work state lives in the repo (these docs + git history) and in GitHub issues. Any new Claude session starts by reading `CLAUDE.md`, the defect register and this plan.

## Backlog (in order)
1. **13B DEV rollout** — blocked on D-001 and D-002: deploy e0f0f42+, run USDA scripts 1 and 2 (dry run, then apply), verify nutrition on DEV, live imports, 13B DEV report.
2. **D-005 matcher misses** — regression fixtures, fix, DEV verify.
3. **Privacy completion** — P1–P5 built and on DEV; 2026-12-26: guardian consent text version (D-022, migration db-review APPROVE, server allow-list added; follow-up before production: consent_text_version reference table with FK), PATCH fix (D-021), P8 documented; owner decisions drafted for P7 (retention 30/7 days), D-009 (anonymise rule A or support process B) and the consent document text.
2a. **D-005** — fixed offline (b0cc420); goes live with the next DEV deploy.
4. **AI-assisted import (Option B, incremental)** — pasted text first, then schema-less web pages, captions, screenshots. Server-side Claude only.
5. **Live verification sweep** — job built 2026-12-26 (`live-check.yml`, import > nutrition > plan > grocery on DEV); blocked by D-020 (DEV email confirmation) until the owner flips one DEV setting. Still to add: barcode live providers (needs FatSecret keys), progress screens.
6. **EAS + Maestro** — once EAS is linked: preview build, Maestro smoke on an EAS simulator, TestFlight internal (owner approval for the first submission).
7. **Release quality gate** — needs specs 34–36 or owner-approved acceptance criteria.
Future (not release): wearables, fitness/energy, AI coach, family/child features, UAE grocery retailer APIs.
