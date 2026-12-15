# ADR-031: Test each content once, build once, deploy that build

Status: proposed, 2026-12-10. Target: roll out with Release 5.7.

## Context

`godseye-platform` (follows `main`, plus a nightly timer) and `godseye-platform-candidate` (manual,
default `develop`) run the same `Jenkinsfile`: one sequential chain. Pull requests get no automatic
check, and `p07-deploy-platform.sh` rebuilds on the server instead of deploying what was tested.

### Measurements

`godseye-platform` builds 48 and 49 (2026-12-09 and 2026-12-10), read from the controller. Both
lasted about 26 minutes; build 49 breaks down as follows.

| Stage | Duration |
|---|---|
| Checkout, install, OpenBao laboratory | 18 s |
| Lint, contracts, typecheck | 10 s |
| Audit and vitest | 18 min 45 s |
| Build | 6 s |
| `runsc` laboratory | 11 s |
| Browser journeys (11 projects, one at a time) | 6 min 32 s |

- Vitest: 246 files, 2717 tests (34 skipped), 2076 s of cumulated file time. The slowest file takes
  47 s and the 20 slowest make 30 % of the total, so the suite parallelises evenly.
- Agent `godseye-work`: 2 vCPU, 6 GiB, 2 executors; vitest runs with `maxWorkers: 2`.
- Host: 14 cores, 20 threads, 62.5 GiB; 43 GiB available at the time of the reading.
- The last eight releases on `main` have exactly the same Git tree as the `develop` commit they
  promoted. Retesting them proved nothing about the content.

### Gaps

- Boards journeys (`test:e2e:boards`), mutation scripts and the PostgreSQL laboratories run nowhere
  in CI.
- `develop` has branch protection but no required status check.
- The nightly timer rebuilds an unchanged `main`.

## Decision

1. **The unit of verification is the Git tree hash**, not the commit or the branch. A tree that
   passed is not tested again.
2. **Pull requests are the gate.** A multibranch job builds same-repository pull requests (never
   forks) and publishes a commit status, required on `develop` and `main`. The controller stays
   private: it polls GitHub and only sends outbound requests.
3. **One pipeline, parallel branches**: static checks; vitest; browser journeys; `runsc`
   laboratory. No test selection at first: with a larger agent the whole suite should fit the gate,
   and `vitest --changed` can miss tests that read scripts or templates from disk.
4. **Build once.** A green build of `develop` archives `release-<tree>.tar.gz` (`dist/`,
   `apps/console/dist`, the Boards build) with a manifest (tree, commit, build number, SHA-256).
5. **A release is a promotion.** The `main` job looks up the archive for `HEAD^{tree}`. If found, it
   verifies the checksum, tags and stops. If not found (hotfix, conflict resolution), it runs the
   full pipeline and produces the archive.
6. **The deploy unpacks the archive.** `p07-deploy-platform.sh` still checks out `main` and runs
   `bun install --frozen-lockfile`, but no longer builds. It refuses a missing or mismatched archive.
7. **Time-dependent and slow checks run nightly** on `develop`: full `bun audit`, mutation scripts,
   `runsc`, laboratories. On pull requests the audit blocks only when `bun.lock` or a `package.json`
   changed.
8. `godseye-platform-candidate` is removed. Pull request #120 (open) lets the console start it and
   names it in its Jenkins grants: whichever lands second must move the trigger to the new jobs.

| When | Runs | Target |
|---|---|---|
| Pull request | all parallel branches, Boards journeys included | under 10 min |
| Merge to `develop` | same, then archive; skipped if the tree already passed | under 10 min |
| Nightly | audit, mutation, laboratories | no gate |
| Release to `main` | lookup, checksum, tag | under 2 min |

## Agent sizing

At two workers vitest takes about 17 minutes of wall time. Six workers would give roughly 6 to 8
minutes. This is an estimate, to be measured.

- **Step A, work VM reboot only:** 6 vCPU, `cpulimit` 6, memory unchanged. Try 4 workers and watch
  memory.
- **Step B, owner decision:** pro 24 GiB, games 8 GiB, work 14 GiB with 8 vCPU. With the 4 GiB ZFS
  ARC this is 50 GiB, the 80 % budget. It reboots `godseye-pro` (platform outage, manual OpenBao
  unseal) and `godseye-games`. Check real guest usage first.

Run one heavy build at a time. The current `Jenkinsfile` takes a second executor for `runsc` on the
same node, so remove that nested agent before setting `numExecutors: 1`.

Worker count comes from the environment, so local runs keep their current default.

## Rollout

Each step is a pull request to `develop` and can be reverted alone. Steps 1 to 5 land before the
release.

1. Agent sizing step A; record it in the execution ledger.
2. New `Jenkinsfile`: parallel branches, Boards journeys, per-branch results. Compare test counts
   with build 49 so that nothing is silently lost.
3. Install `github-branch-source`, add a credential that may write commit statuses (owner), define
   the multibranch job. Prepared in `infra/jenkins/multibranch.yaml` and two `p23-*` scripts rather
   than in `jenkins.yaml`, which other scripts apply before the plugin exists; the build agent also
   drops to one executor. Procedure: [Pull request checks](../operations/ci-pr-checks.md).
4. Make the status required on `develop` and `main`.
5. Archive step, promotion job, nightly job, and the new deploy path with a rollback to the previous
   archive.
6. Release 5.7: verify on `develop`, promote, deploy the archive, tag `v5.7`. Disable the two old
   jobs and delete them after one more successful release.

## Consequences

- A release no longer waits for a second run, and the server runs the tested bytes.
- Jenkins archives become release inputs: keep those of deployed releases, whatever the discard
  policy says.
- Pull request code runs on the VM that also hosts the delivery agent. Same-repository branches
  only; archives are built only from `develop` and `main` in a clean workspace.
- A green tree is not retested when external conditions change; the nightly job covers that.
- Rejected: moving to GitHub Actions (Jenkins remains the build system); test selection by changed
  files as a first step.

## To verify during implementation

- Vitest 5.1 options for worker count and sharding, against its current documentation.
- Durations of the mutation scripts (never measured here).
- The configuration advertises an `ubuntu2604` label on `godseye-work`, while
  `Jenkinsfile.ubuntu-labs` says the agent is Debian 13. Correct the label or provide that agent.
- Step A was applied on 2026-12-10 (ledger entry 044). The first parallel build on 2 vCPU took about
  25.5 minutes, against 26 before. On 6 vCPU it took 15 min 52 s with 2 workers and 12 min 56 s with 4
  (entry 044); under 10 minutes needs more CPU or vitest split over two agents.
