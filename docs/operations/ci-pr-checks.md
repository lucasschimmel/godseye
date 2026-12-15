# Pull request checks (ADR-031, step 3)

Status: **prepared, not executed.** Nothing below has been run on the server. Each run must be recorded as a
new entry in [dedicated-server-execution.md](dedicated-server-execution.md). Design:
[ADR-031](../adr/ADR-031-ci-cd-test-once-deploy-the-artifact.md).

A multibranch job, `godseye-platform-prs`, builds every pull request of this repository merged with its
target branch, with the repository `Jenkinsfile`, and publishes the commit status
`continuous-integration/jenkins/pr-merge`. Making that status required on `develop` and `main` is step 4
and happens only after a pull request has gone green through this job.

| Script (in `infra/dedicated-server/`) | Who | What |
|---|---|---|
| `p23-install-github-branch-source.sh` | root on `godseye-pro` | Installs the GitHub Branch Source plugin and 6 missing dependencies, each checksum-pinned. Restarts Jenkins. |
| `p23-enable-pr-checks.sh <app-id> <key.pem>` | root on `godseye-pro` | Declares the credential, installs `infra/jenkins/multibranch.yaml`, sets the build agent to one executor. Restarts Jenkins and rolls back if it does not come back with its jobs. |

Run both between builds: a Jenkins restart aborts a running build.

## 1. Owner: create the GitHub App

The platform repository is read through an SSH deploy key, which cannot write commit statuses and cannot
list pull requests. A dedicated App keeps this separate from the delivery App of the platform.

1. GitHub, _Settings › Developer settings › GitHub Apps › New GitHub App_. Name: `godseye-ci`. Homepage:
   the repository URL. **Webhook: inactive** (Jenkins is private and receives none).
2. Repository permissions: _Metadata_ read, _Contents_ read, _Pull requests_ read, _Commit statuses_
   **read and write**. Nothing else.
3. _Where can this App be installed:_ only on your account. Create it, note the **App ID**, then _Generate a
   private key_ (a `.pem` file downloads).
4. _Install App_ on your account, **only on the repository `godseye`**.

## 2. Copy the key to the server

From the workstation, WireGuard on, then delete the local copy once the script has run:

```powershell
scp "$HOME\Downloads\godseye-ci.<date>.private-key.pem" godseye-pro:/tmp/godseye-ci.pem
```

## 3. Run the two scripts on `godseye-pro`

Both come from the `main` checkout in `/opt/godseye/infra/dedicated-server`, after the release that
contains them is deployed.

```
bash p23-install-github-branch-source.sh
bash p23-enable-pr-checks.sh <app-id> /tmp/godseye-ci.pem
rm -f /tmp/godseye-ci.pem
```

The second script ends with `PR_SCAN_OK` when the first scan of the repository succeeded, or
`PR_SCAN_PENDING` with the last lines of the scan log. Typical causes of a pending scan: wrong App id or
key, the App not installed on the repository, a missing permission.

## 4. Check

- Open a pull request. Within about two minutes the job `godseye-platform-prs` shows `PR-<number>` and
  starts a build; the pull request gets a `continuous-integration/jenkins/pr-merge` status.
- If the checkout fails, check that the build agent can reach `github.com` over HTTPS: the job clones
  with the App token. The platform jobs clone over SSH, which does not prove HTTPS egress.

## Notes

- **Forks:** the job has no fork discovery, so a fork's pull request is never built.
- **One heavy build at a time:** `godseye-work` has one executor, so pull request builds queue behind each
  other and behind `godseye-platform`. A new push to a pull request aborts its previous build.
- **Rollback:** `p23-enable-pr-checks.sh` keeps the previous files in
  `/var/lib/godseye/rollback/p23-<timestamp>/` and restores them itself if the jobs are missing after the
  restart. By hand: remove `03-ci-github-app.yaml` and `04-platform-prs.yaml` from
  `/var/lib/jenkins/casc_configs/`, restore `02-work-agent.yaml` from the backup, restart Jenkins.
- **Why not in `jenkins.yaml`:** that file is applied by other scripts (`p07-update-jenkins-jobs.sh`,
  `p22-platform-jenkins-trigger.sh`) at times when the plugin or the credential may not exist yet.
