---
name: paperclip-deploy-dev-work
description: >-
  Use when asked to deploy, update, verify, or roll back the Paperclip Git
  installation on AxonCode dev-work, including deploying a merged fork PR or
  recovering an installer failure during that rollout.
---

# Deploy Paperclip on dev-work

Work as `dev` on `dev-work` against the authorized release in
`AlexDev1/paperclip`. This workflow serves the shared Paperclip systemd
instance. For an isolated project workspace use
[paperclip-dev-workspace-run-verify-fix](../paperclip-dev-workspace-run-verify-fix/SKILL.md).
For an upstream public release use [release](../release/SKILL.md).

## Qualify the release

1. Read the repository instructions and [development setup](../../../doc/DEVELOPING.md).
   Confirm the target fork, branch, full SHA and scope of the owner's
   authorization. For a merged PR, compare its `merge_commit_sha` to the commit
   approved for deployment. Carry source-check evidence from an earlier commit
   only after comparing the full Git trees and the check's inputs. Keep
   workspace changes unrelated to the rollout out of the release.
2. Query the applicable GitHub runs for their head SHA, conclusion and job
   results. A `startup_failure` with zero jobs supplies no CI coverage. Report
   each failed or missing required check and whether the owner explicitly
   authorized this rollout with that gap. Reuse authorization for the exact
   action already granted. An earlier conditional authorization remains
   conditional until the condition passes or the owner supersedes it.
3. Record the old service PID, SHA and payload, the current health, and the
   rollback plan. Confirm the supported Node version and, for a Git source
   build, Corepack/pnpm, the Runner Rust toolchain, memory and disk headroom.
   Check how the unit passes its runtime environment. For migration changes,
   restore a fresh copy to isolated PostgreSQL and apply the candidate
   migrations there before switching the live instance.

## Back up and install

Run from the authorized host and identity. In a Bash session:

```bash
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export PAPERCLIP_HOME=/home/dev/.local/share/paperclip
export PAPERCLIP_INSTANCE_ID=default
pc_cli=/home/dev/.local/bin/paperclipai
pc_service=paperclipai.service
pc_manifest="$PAPERCLIP_HOME/cli/install.json"
pc_api=http://10.101.0.20:3101/api

systemctl --user show "$pc_service" -p ActiveState -p MainPID -p KillMode
jq '{source, repo, ref, sha, version, payloadPath}' "$pc_manifest"
curl --noproxy '*' -fsS --max-time 10 "$pc_api/health"

pc_backup_dir=$(mktemp -d /tmp/paperclip-before-deploy.XXXXXX)
"$pc_cli" db:backup --config "$PAPERCLIP_HOME/instances/default/config.json" \
  --dir "$pc_backup_dir" --json
```

Verify the returned backup path, ownership, mode and archive integrity with
`gzip -t`. Keep a verified backup and record its path. Install from the fork
with `"$pc_cli" install --repo AlexDev1/paperclip --ref "$pc_release_sha" --yes`
using the validated full SHA. The installer builds and smoke-tests a staged
payload before flipping `cli/current`. Keep the old service serving during
the build. The pinned `update` command alone retains its existing release pin.

If packaging fails, stop at the failed phase and compare with the same
candidate's [release pipeline](../../../scripts/release.sh) and
[release helpers](../../../scripts/release-lib.sh). Retry the first failing
phase before another full build if exact-candidate artifacts are available.
For the managed installer's staging gap, apply only the candidate's packaging
steps in its isolated checkout. The command-runner hook in
[`installCommand`](../../../cli/src/commands/install.ts) can add these steps
while retaining manifest, lock, smoke check and atomic activation behavior.

| Symptom | Recovery |
| --- | --- |
| Bundler cannot copy `server/ui-dist` | After the workspace build, run `scripts/prepare-server-ui-dist.sh` in the staged checkout. Reuse UI output only from that same checkout and SHA. |
| Bundler cannot copy `server/skills` | Stage the candidate's root `skills/` into the package directories listed in its `release.sh` before packing. Check every path in the server package's `files` list. |
| `npm pack` invokes workspace-only `prepack` inside a prepared bundle | Run the candidate-owned `run_bundled_npm_pack` from [`scripts/release-lib.sh`](../../../scripts/release-lib.sh) on the staged bundle from the verified full SHA. It invokes the pinned npm version. Its `--ignore-scripts` is scoped to packing an already built and staged bundle. Keep final installation and runtime checks in place. |
| `ETARGET` for a workspace dependency, e.g. `@paperclipai/plugin-sdk@0.3.1` while the staged SDK is `1.0.0` | Compare the bundled manifest with the source workspace dependency and the actual staged tarball. In the disposable staged manifest, resolve the original workspace reference against the actual candidate tarball version, retaining a workspace range prefix where applicable. After install, inspect dependency resolution or the install lock to confirm the dependency came from that tarball. Preserve source code and package versions. |

## Switch and prove the result

1. Confirm the manifest's source, fork and full SHA, its resolved payload and
   its previous SHA. Wait for executing work and preserve durable queued runs.
   If ongoing wake admissions prevent
   an idle window, use the authorized instance task-drain endpoint with a
   bounded TTL. Inspect `GET /api/instance/task-drain` first, preserve any
   pre-existing drain, and check `quiescent: true`, zero executing runs and
   zero pending wakes immediately before restart. The company live-runs API
   includes durable `queued` rows, so count `running` separately. Inspect a
   long-running job's status and latest output before drawing conclusions.
   Preserve active runs. A separate process group can still share the service's
   systemd cgroup, so verify continuity before relying on
   [hot restart](../../../doc/hot-restart-deploys.md).
2. Restart `systemctl --user restart paperclipai.service`. Confirm a new PID,
   the install pin, an active unit and a fresh `/api/health` response with
   `status: ok`, `bootstrapStatus: ready`, authenticated mode and private
   exposure. Verify that admission reopens and that any sampled queued run
   starts or remains queued for its ordinary dependencies. If a restart is
   abandoned, release only your own drain or let its bounded TTL expire and
   verify admission.
3. Exercise the actual workflow that the owner asked to deploy. Use Board
   authentication as described in [AGENTS.md](../../../AGENTS.md) and keep the
   token out of arguments and output. For a Paperclip implementation handoff,
   check the route and its authorization, the exact plan document revision and
   assigned agent, and the pending human-only confirmation. Replace a stale
   question only after verifying the replacement exists and cancelling the
   obsolete card will not trigger a conflicting wake. Leave the user's
   implementation approval pending unless separately given.
4. If the new service fails to start or fails acceptance, inspect bounded
   systemd logs and fix the concrete failure. Roll back the binary with
   `paperclipai update --rollback` when authorized and when the previous
   package is compatible with the migrated schema. Confirm the previous SHA,
   health and run admission after rollback. Database restore is a separate
   decision because writes after the backup can be lost.

## Closeout and improve this skill

Every rollout, including a failed or rolled-back attempt, ends with a review
in the existing task or handoff. Record the fork and full SHA, what passed,
what failed, each diagnosed cause, what you changed, and the evidence from
rerunning the failed step. Include the live status, remaining actions, and
any missing CI or workflow evidence. Give the owner the ready location and
the action needed to use or merge it.

Compare the review with this skill before closing the task. Edit this file
with every newly proven reusable check or recovery and remove advice
invalidated by the release. Record the resulting skill commit or record that
the review found no reusable change. Keep the release-specific logs and
backup location in the existing handoff. Validate the changed skill and test
its instructions against the release scenario. Commit only the skill changes
in `develop`, then publish and merge to the fork's `master` when authorized
and conflict-free. Verify the merged revision.
