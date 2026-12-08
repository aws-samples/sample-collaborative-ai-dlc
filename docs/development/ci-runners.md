# CI runners

The GitHub Actions jobs of the repository run on the AWS CodeBuild project
`collaborative-github`. The project is registered for the repository as a
runner. For each job that asks for it, CodeBuild starts one build; the build
runs that one job and ends with it. A job starts within about half a minute.
On GitHub-hosted runners, jobs of the repository waited 9 to 26 minutes for a
runner on 2026-12-07.

The project is configured by hand, not by Terraform. This page records the
settings that the workflows depend on. Update it together with the project.

## Who gets a runner

A job on the project runs in the AWS demo account with the service role of the
project. That role can read the credential that connects CodeBuild to GitHub.
CodeBuild registers runners with it, so it has administration rights on the
repository. Code that nobody with write access chose must therefore not run on
the project.

The workflow files do not ensure this. For a `pull_request` run, GitHub takes
them from the pull request, so a pull request from a fork can change `runs-on`
to the label of the project. These settings ensure it, and a pull request
cannot change them:

- **Webhook filter of the project.** CodeBuild starts a build only for a
  queued job whose sender is an account with write access to the repository
  (`ACTOR_ACCOUNT_ID`). For a run of a pull request from a fork, the sender is
  the author of the pull request, also after a maintainer approved or re-ran
  the run. A job of such a run that asks for the project gets no runner, and
  GitHub ends it after 24 hours. GitHub does not document which account it
  names as sender. The deliveries of this webhook showed the author on
  2026-12-08: in 21 runs that a maintainer approved, and in a finished run
  that a maintainer re-ran.
- **Approval of outside runs.** The repository requires **Approve and run**
  for every outside contributor (**Settings → Actions → General**). Keep this
  setting.

The filter decides by the sender, so one thing is left to the maintainer.
Read a pull request from a fork that changes `.github/workflows/` before you
approve its run. Do not push to its branch, and do not push its commits to a
branch of this repository, before you have read those changes: then you are
the sender. A job of a pull request from a fork that waits for a runner shows
that the pull request changed `runs-on`. Do not re-run it; read the changes.

The filter lists accounts. Update it when someone gains or loses write access;
see [Change the accounts](#change-the-accounts).

Comment approval of CodeBuild is on for all pull requests, which is the
default. It is not part of the boundary: the CodeBuild documentation does not
say whether it holds a job of a runner project, and it was not tested. Leave
it on.

### What a job can reach

The settings above decide who starts a run. They do not limit what a run
executes. Every step of a job on the project can use the service role, and so
read the credential: the steps of the workflow, the actions it uses, the
install scripts that `npm ci` runs for dependencies, and the tests. On a
GitHub-hosted runner, such code reaches the workflow token of its job, which
is read-only in most jobs. A dependency update from Dependabot runs on a
GitHub-hosted runner in its pull request, and on the project after the merge.

The maintainers accept this risk. The credential is an OAuth token of the
GitHub account that connected CodeBuild to GitHub. It acts as that account, it
is not limited to this repository, and it has no expiry date. A credential
limited to this repository needs the GitHub App connection of CodeBuild or a
token of a separate account, and the repository can use neither.

The settings of that account list what the token may do, under
**Applications → Authorized OAuth Apps → AWS CodeBuild**. Revoking it there
ends the access at once. The project then starts no runner until it is
connected to GitHub again in the CodeBuild console.

## Which runs ask for the project

A job asks for the project with the label
`codebuild-collaborative-github-<run id>-<run attempt>`. Every job chooses its
runner with the same expression:

```yaml
runs-on: ${{ github.repository == 'aws-samples/sample-collaborative-ai-dlc' && !endsWith(github.actor, '[bot]') && (!github.event.pull_request || (github.event.pull_request.head.repo.id == github.event.repository.id && github.event.pull_request.user.type != 'Bot')) && format('codebuild-collaborative-github-{0}-{1}', github.run_id, github.run_attempt) || 'ubuntu-latest' }}
```

The expression protects nothing. It sends each run that would get no runner
from CodeBuild to a GitHub-hosted runner, so that it does not wait.

| Run                                                                      | Runner        |
| ------------------------------------------------------------------------ | ------------- |
| Push to `main`, schedule, manual run, release, deployment                | CodeBuild     |
| Pull request from a branch of this repository, opened by a person        | CodeBuild     |
| Pull request from a fork                                                 | GitHub-hosted |
| Run started by a bot, and pull request opened by a bot                   | GitHub-hosted |
| Issue Labels, because any account can open an issue                      | GitHub-hosted |
| PR Quality Comment, which only handles pull requests from forks and bots | GitHub-hosted |
| Any run in a fork of the repository                                      | GitHub-hosted |

Bots are Dependabot and the app of the platform, `collaborative-ai-dlc[bot]`,
which opens pull requests from branches of this repository. The rule for pull
requests applies to every event that carries one, so PR Labels and PR Review
Signals, which run on `pull_request_target`, follow it too. A fork of the
repository has no such project.

A run of an account that has write access but is missing in the filter asks
for the project and waits. That is the sign that the filter is out of date.

The image scans of Container Images have two differences. On CodeBuild, the
AgentCore scan adds `-arm-3.0-large` to the label to get an ARM build. On
GitHub-hosted runners, the scans use `ubuntu-24.04-arm` and `ubuntu-24.04`.

`scripts/test/workflow-hygiene.test.mjs` fails when a job names the project
without this expression, and when a workflow that any account can start names
it. CodeQL default setup is not a workflow of the repository and stays on
GitHub-hosted runners.

## Project settings

| Setting          | Value                                                                                       | What depends on it                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Name             | `collaborative-github`                                                                      | The label in every workflow                                                                                                        |
| Account, Region  | The AWS demo account of [Demo deployments](demo-deployment.md), `us-east-1`                 |                                                                                                                                    |
| Project type     | Runner project for this repository, without a buildspec                                     | CodeBuild sets up the GitHub Actions runner itself                                                                                 |
| Webhook          | Event `WORKFLOW_JOB_QUEUED`, and `ACTOR_ACCOUNT_ID` matching the accounts with write access | Who gets a runner; see [above](#who-gets-a-runner)                                                                                 |
| Comment approval | All pull requests; approver roles Write, Maintain and Admin (the CodeBuild default)         | Not relied on; see [above](#who-gets-a-runner)                                                                                     |
| Image            | `aws/codebuild/standard:8.0` (Ubuntu 24.04, the release of `ubuntu-latest`)                 | Steps use `apt-get`, `sudo`, `shellcheck` and `gh`. `actions/setup-python` has no build for Amazon Linux                           |
| Compute          | On-demand EC2, x86_64, `BUILD_GENERAL1_LARGE`, no fleet                                     | Terraform Validate needs x86: `.terraform.lock.hcl` has no checksums for `linux_arm64`. The Yjs image is deployed as `linux/amd64` |
| ARM override     | Label suffix `-arm-3.0-large`: `aws/codebuild/amazonlinux2-aarch64-standard:3.0`, large     | The AgentCore image scan, because AgentCore Runtime runs ARM64. Its steps only need Docker                                         |
| Privileged mode  | On                                                                                          | `docker build` in the image scans and the deployment, Testcontainers in the backend tests                                          |
| Docker server    | None                                                                                        | With a Docker server, `docker build` answered 403 and CodeBuild ignored the ARM override without an error                          |
| Build timeout    | 180 minutes                                                                                 | The longest job timeout, that of the deployment job in Deploy Demo. CodeBuild stops a build at this limit, and the job with it     |
| VPC              | None                                                                                        | Builds reach the internet from addresses that CodeBuild shares between its users; see [Limits](#limits)                            |
| Service role     | `codebuild-collaborative-github-service-role`, see below                                    | Every job on the project can use this role                                                                                         |
| Logs             | CloudWatch Logs, group `/aws/codebuild/collaborative-github`                                | The runner name of a job is the ID of its build                                                                                    |

The service role allows:

- writing the log group of the project and its CodeBuild report groups;
- `secretsmanager:GetSecretValue` on the secret with the GitHub connection of
  the project. CodeBuild reads it through this role to reach GitHub, and so
  can every job; see [What a job can reach](#what-a-job-can-reach);
- reading and writing S3 buckets named `codepipeline-us-east-1-*`. This comes
  from the console default. The account has no such bucket, and no workflow
  needs the statement;
- pulling images through the [Docker Hub cache](#docker-hub-cache).

Add no other access to this role for a workflow. The deployment jobs get
their AWS access through OIDC and the deployment role of their GitHub
environment, as [Demo deployments](demo-deployment.md) describes.

## Docker Hub cache

Docker Hub limits image pulls per address, and a build shares its address
with other users of CodeBuild. A refused pull (HTTP 429) fails the job. On the
CodeBuild runner, jobs therefore pull Docker Hub images through a pull through
cache of Amazon ECR, in the account and Region of the project:

| Part                  | Value                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Cache rule            | Repository prefix `docker-hub`, upstream `registry-1.docker.io`                                                                            |
| Docker Hub credential | Secrets Manager secret `ecr-pullthroughcache/docker-hub` with the keys `username` and `accessToken`. ECR reads it; the service role cannot |
| Access of the runner  | `ecr:GetAuthorizationToken`, and on `repository/docker-hub/*` the pull actions, `ecr:BatchImportUpstreamImage` and `ecr:CreateRepository`  |

ECR fetches an image from Docker Hub on its first pull, with the credential of
the rule, and keeps it in a repository `docker-hub/<image>`. For a later pull
it asks Docker Hub for a newer version only when it has not done so in the
last 24 hours. The number of CI runs therefore does not count against the
limit of Docker Hub.

Two kinds of jobs use the cache. Each has the step **Use the Docker Hub cache
of the CodeBuild runner**, which logs Docker in to the registry with the
service role and runs only on the CodeBuild runner:

- **Backend tests** (Unit Tests and the coverage jobs of PR Quality). The step
  sets `TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX`. Testcontainers then takes
  `tinkerpop/gremlin-server`, `amazon/dynamodb-local` and its own
  `testcontainers/ryuk` from the cache. Another image or tag in
  `test/gremlin-setup.js` or `test/dynamodb-setup.js` needs no change here.
- **Deployment** (Deploy Demo). The step names `tonistiigi/binfmt` in the
  cache as the QEMU image.

GitHub-hosted runners pull from Docker Hub directly. A job on the CodeBuild
runner that pulls another Docker Hub image needs the same step.

## Limits

- **Shared addresses.** Services that limit requests per address count the
  requests of all CodeBuild users together. Requests to the GitHub API
  therefore carry the workflow token (`tflint --init` in Terraform Validate),
  and Docker Hub images come through the [Docker Hub cache](#docker-hub-cache).
- **ARM64 emulation.** The runner does not mount `binfmt_misc`. A QEMU setup
  then reports success, but its registration ends with its container, and an
  ARM64 binary fails with `exec format error`. The deployment job, which
  builds the AgentCore image for ARM64 on the x86 runner, mounts `binfmt_misc`
  before it sets up QEMU. Another job that needs emulation has to do the same.
- **Root.** Jobs run as root in a container. A test that relies on a file
  permission to make a step fail does not fail there.
- **Two images.** The ARM override gives an Amazon Linux image, not Ubuntu. A
  job that uses it cannot use `apt-get`.

## Change or recreate the project

Read the current settings with:

```bash
aws codebuild batch-get-projects --names collaborative-github --region us-east-1
```

To recreate the project, create a CodeBuild project of the type **Runner
project** with the provider GitHub and this repository, and apply the settings
of the table. CodeBuild creates the webhook in the repository. Then start a
workflow by hand, for example `gh workflow run lint.yml`, and check that the
runner name of the job is a CodeBuild build ID.

To recreate the Docker Hub cache, store a Docker Hub user name and a read-only
access token in the secret, create the rule, and give the service role its
access:

```bash
aws secretsmanager create-secret --region us-east-1 \
  --name ecr-pullthroughcache/docker-hub \
  --secret-string '{"username":"<Docker Hub user>","accessToken":"<access token>"}'

aws ecr create-pull-through-cache-rule --region us-east-1 \
  --ecr-repository-prefix docker-hub \
  --upstream-registry-url registry-1.docker.io \
  --credential-arn <ARN of the secret>

aws iam put-role-policy \
  --role-name codebuild-collaborative-github-service-role \
  --policy-name docker-hub-cache \
  --policy-document '{
    "Version": "2012-10-17",
    "Statement": [
      { "Effect": "Allow", "Action": "ecr:GetAuthorizationToken", "Resource": "*" },
      {
        "Effect": "Allow",
        "Action": [
          "ecr:BatchCheckLayerAvailability",
          "ecr:BatchGetImage",
          "ecr:GetDownloadUrlForLayer",
          "ecr:BatchImportUpstreamImage",
          "ecr:CreateRepository"
        ],
        "Resource": "arn:aws:ecr:us-east-1:<account ID>:repository/docker-hub/*"
      }
    ]
  }'
```

The secret must use the default `aws/secretsmanager` key, and its name must
start with `ecr-pullthroughcache/`.

### Change the accounts

The webhook filter lists the GitHub account IDs with write access. When
someone gains or loses write access, set it again:

```bash
ids="$(gh api 'repos/aws-samples/sample-collaborative-ai-dlc/collaborators?per_page=100' \
  --paginate --jq '.[] | select(.permissions.push) | .id' | paste -sd '|' -)"

aws codebuild update-webhook --project-name collaborative-github --region us-east-1 \
  --filter-groups "[[{\"type\":\"EVENT\",\"pattern\":\"WORKFLOW_JOB_QUEUED\"},{\"type\":\"ACTOR_ACCOUNT_ID\",\"pattern\":\"^($ids)\$\"}]]" \
  --pull-request-build-policy '{"requiresCommentApproval":"ALL_PULL_REQUESTS","approverRoles":["GITHUB_WRITE","GITHUB_MAINTAIN","GITHUB_ADMIN"]}'
```

Until then, the jobs of a new account wait for a runner, and CodeBuild answers
their `workflow_job.queued` deliveries with `No build triggered for specified
payload`. A push to `main` carries the account that merged. A scheduled run
carries the account that GitHub shows as the actor of the run, a maintainer.

### Rename the project

The name of the project is part of the label. To rename the project, change
the label in the same pull request everywhere it occurs:

```bash
grep -rn 'codebuild-collaborative-github' .github/workflows scripts/test docs/development/ci-runners.md
```

A job that asks for a label without a project gets no runner. When a job does
not start, open **Settings → Webhooks** in the repository and read the answer
of CodeBuild to the `workflow_job.queued` delivery of that job.
