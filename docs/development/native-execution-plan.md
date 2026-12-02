# Native execution: PR plan

Agreed on 2026-11-26. Rewritten on 2026-12-01 around a methodology adapter, which has a section of its own below. This document is the single source of truth for the native execution work. Names of fields, error codes, commands, files and branches are proposals; a PR may change them.

## Goal

A member runs an intent with a methodology's own tooling ("native") instead of the platform's stage engine. The first methodology, and the only one this plan builds, is AI-DLC. Native reuses the existing runtime image, credential chain, orchestrator, gates, graph and UI. What is specific to a methodology sits behind one adapter, so that another methodology can be added later without a change to the orchestrator or the frontend (D83). The work lands as small, stacked PRs on `main`, hidden behind a runtime flag until it is ready. The target is near feature parity with platform intents.

## How this document is used

- **Lives in the repository.** The document is committed with PR 1, at the bottom of the stack.
- **Updated in every PR.** Each PR ticks the criteria it meets and records any change to a decision, a criterion or the order.
- **Testing steps at the end.** A PR's section ends with the steps of the checks the plan owner makes by hand, and the handover ends with the same steps (D73).
- **Details per PR.** Details are settled when a PR starts, so the pieces fit together. A decision made there is added to the decisions table.
- **Risk accepted.** The checks under "Checks to do first" happen inside their PR, not before the work starts. A late surprise is an accepted risk.
- **Nothing dropped silently.** Postponed work goes into "Open topics". Whoever works on a PR adds a topic as soon as one comes up.

## Terms

| Term                | Meaning                                                                                                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Platform intent     | Today's v2 intent. Unchanged by this plan.                                                                                                                                                                                                        |
| Native intent       | An intent with `engine: "native"`.                                                                                                                                                                                                                |
| Methodology         | A way of working that brings its own tooling for a coding CLI: instructions, commands and records. AI-DLC is the only one for now.                                                                                                                |
| Host                | Everything in native execution that knows no methodology: the flag, the draft, the workspace, the sandbox scope, the checkout, the credentials, the run of the CLI, the orchestrator loop, the gates, the stage rows, the graph and the delivery. |
| Adapter             | The one module that knows a methodology: how it is installed and updated, what a turn runs, how the end of a turn is read, and where its progress, its documents and its finished units are found.                                                |
| Workspace           | The native intent's directory on EFS. It holds the repository checkouts and the CLI's conversation store. A methodology may keep documents beside the repositories (D98).                                                                         |
| Document root       | A directory in the workspace that an adapter names as a place of its methodology's documents: a repository, a directory in one, or a directory beside the repositories (D98).                                                                     |
| Turn                | One run of the coding CLI in the workspace. It ends when the methodology waits for a human, reports completion, or fails. The adapter reads which of these happened (D87).                                                                        |
| Methodology setting | The space setting `nativeMethodology`: the id of the space's methodology and the settings that its adapter defines (D84).                                                                                                                         |
| AI-DLC source       | The settings of the AI-DLC adapter: the Git repository and ref a space takes AI-DLC from.                                                                                                                                                         |
| Primary repository  | The repository the member picks for the methodology to work from. For AI-DLC it holds the framework files and records, and AI-DLC runs from its root.                                                                                             |
| Flag                | The SSM parameter `/<project>/<env>/native-execution`, of type `String`. `enabled` switches native on; anything else, or no parameter, off.                                                                                                       |

## Decisions this plan is built on

All confirmed by the plan owner on 2026-11-26. D4 to D7, D9, D10, D12 and D14 were changed or reworded on 2026-12-01 with the methodology adapter; each row says how.

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                          |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Small PRs into `main`, hidden behind a flag. Reuse the runtime image, credential chain and UI. No separate control plane.                                                                                                                                                                                                                                                         |
| D2  | One shared EFS mount. The harness sandbox isolates workspaces from each other. Since D48 it also keeps the processes of platform intents away from the mount.                                                                                                                                                                                                                     |
| D3  | The flag is a runtime platform setting in SSM, like `stage-skipping`. Terraform has one variable, for the storage only.                                                                                                                                                                                                                                                           |
| D4  | The methodology of a space's native intents is a space setting, and the setting holds that methodology's own settings (D84). For AI-DLC these are the AI-DLC source. Unset means AI-DLC from upstream `awslabs/aidlc-workflows` at its newest stable release tag. Changed by D84; it was a setting for the AI-DLC source alone.                                                   |
| D5  | The AI-DLC source may be any Git repository on any connected provider, private ones included, through the existing connections. A rule of the AI-DLC adapter since D83.                                                                                                                                                                                                           |
| D6  | One install path for every AI-DLC source: clone at the ref, run the repository's own packaging script, copy the result into the workspace. No dependency on published releases. A rule of the AI-DLC adapter since D83; the host runs the steps (D86).                                                                                                                            |
| D7  | An intent keeps the methodology and the version it started with; for AI-DLC the version is the commit. Updating the version is an explicit member action, and that action is in the first release. Widened by D85; it named the AI-DLC commit only.                                                                                                                               |
| D8  | Claude Code first. Codex, OpenCode and Kiro follow as one PR each.                                                                                                                                                                                                                                                                                                                |
| D9  | No push per turn. With the PR strategy `intent-pr`, commit, push and pull request happen once, at the end. With `pr-per-unit`, each finished unit is also committed, pushed and given its pull request. Changed by D33; it was "once, at the end" for every intent. Since D89, commits that the CLI or the methodology makes locally are allowed and are delivered with the rest. |
| D10 | AI-DLC's records live inside the primary repository; since D83 this is a rule of the AI-DLC adapter. The commit contains everything Git does not ignore, AI-DLC's framework files included. Since D98 the primary repository is also the document root that the AI-DLC adapter names.                                                                                             |
| D11 | An intent may have several repositories. The member picks the primary one.                                                                                                                                                                                                                                                                                                        |
| D12 | The methodology's stages are written into the existing stage rows. The plan the UI joins them against comes from the progress the adapter reports (D88); the AI-DLC adapter reads it from AI-DLC's state file. Reworded with D88; it named AI-DLC's state file as the source.                                                                                                     |
| D13 | Stage rows for native are display only, have one writer, and can be rebuilt from the file. Stage actions (rewind, revise, recompose and similar) are refused in the first release.                                                                                                                                                                                                |
| D14 | No check of the methodology's version or identity anywhere. An unknown format degrades to a simpler view; it never blocks a turn. It never counts as completion either: a turn whose end the adapter cannot read is `needs-attention`, not `done` (D87).                                                                                                                          |
| D15 | Near feature parity with platform intents is the target. Attachments and tracker-issue import apply to native intents.                                                                                                                                                                                                                                                            |
| D16 | A space's custom MCP servers apply to native turns.                                                                                                                                                                                                                                                                                                                               |
| D17 | A workspace lives until its intent is deleted.                                                                                                                                                                                                                                                                                                                                    |
| D18 | Output and usage per stage come after the release. Postponed work is tracked under "Open topics".                                                                                                                                                                                                                                                                                 |
| D19 | The PRs are stacked: one branch per PR, named `feat/native-<description>`, each based on the branch of the PR before it. Rebase onto `main` before working. One checkout, no worktrees.                                                                                                                                                                                           |
| D20 | Dev is deployed only through `scripts/deploy-terraform.sh dev` and `scripts/deploy-frontend.sh dev`.                                                                                                                                                                                                                                                                              |

Three consequences worth knowing before starting:

- **Sandbox always on for native.** D2 only isolates if every native process runs in the sandbox, whatever the Admin sandbox setting says.
- **A methodology's code runs in the runtime.** An install executes code from outside the platform: for AI-DLC, D6 runs the source's packaging script. It runs in the same sandbox as the CLI.
- **The commit is the version.** With D6 there is no release-signature check. The intent records the exact commit instead.

### Decisions taken in the PRs

Settled when a PR started, on the date given. "Plan owner" means the plan owner chose it. "Proposed" means the PR proposed it and the plan owner raised no objection; it can still be changed.

| #   | PR  | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Source     |
| --- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| D21 | 1   | A native draft holds every repository of the space from the start, as a platform intent does. The member's `primaryRepo` is stored and comes first in `repos`. It is required when the space has several repositories. This replaces "one repository until PR 19".                                                                                                                                                                                                                                                                                                                                                  | Plan owner |
| D22 | 1   | A native draft snapshots every space setting a platform draft snapshots, except workflow, scope, release and stage skipping. Whether a native turn honours a setting is decided by the PR that uses it, or by the parity review in PR 23.                                                                                                                                                                                                                                                                                                                                                                           | Plan owner |
| D23 | 1   | For PR 1: local commits on the branch are allowed as validated slices land. Push and pull request wait for the plan owner. Asked again when the next PR starts.                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Plan owner |
| D24 | 1   | `engine` on create: absent or `null` is a platform intent and stores nothing. `"native"` is native. Anything else is 400 `engine_invalid`. Only native rows and responses carry `engine` and `primaryRepo`.                                                                                                                                                                                                                                                                                                                                                                                                         | Proposed   |
| D25 | 1   | Refused on a native create and on PATCH of a native draft, with 400 `native_input_not_supported`: `scope`, `composedGrid`, `policyScope`, `skipStageIds`, `aidlcSettings`, `methodologyReleaseId`, `methodologyReleaseTest`, `constructionGateAutonomy`, `sparseCheckout`.                                                                                                                                                                                                                                                                                                                                          | Proposed   |
| D26 | 1   | `engine` in any PATCH body is 400 `engine_immutable`. A native draft's title, prompt and conversation language can be saved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Proposed   |
| D27 | 1   | A native execution that reaches the orchestrator is refused right after `load-meta`, with reason `native_engine_unsupported`. Nothing is written, so a stray invocation cannot turn a draft into a failed intent.                                                                                                                                                                                                                                                                                                                                                                                                   | Proposed   |
| D28 | 1   | The space detail response reports `nativeExecution: "enabled" \| "disabled"`, for v2 spaces only. The space list does not report it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Proposed   |
| D29 | 1   | Terraform does not create the flag's parameter. A deployment that never set it has native off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Proposed   |
| D30 | 1   | A space without a repository cannot hold a native intent (400 `native_repository_required`), because the primary repository holds AI-DLC's records (D10).                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Proposed   |
| D31 | 1   | The space detail response keeps the flag for one minute per warm Lambda container, because every open space page polls that response. A switch of the flag reaches the browser within that minute. Intent creation reads the flag uncached. A failed read is logged and counts as disabled.                                                                                                                                                                                                                                                                                                                         | Proposed   |
| D32 | 1   | A native create makes the PR-strategy check of a platform create: `pr-per-unit` in a space with a provider that has no draft pull requests is 409 `PR_STRATEGY_UNSUPPORTED`. Changed with D33. Before, the check was skipped, because native delivery did not use the value.                                                                                                                                                                                                                                                                                                                                        | Proposed   |
| D33 | 1   | Native intents honour the space's PR strategy. With `pr-per-unit`, a unit that AI-DLC has finished is committed and pushed and gets its pull request, without waiting for the end of the intent. There is still no push per turn. This changes D9 and takes the pull request per unit out of T5.                                                                                                                                                                                                                                                                                                                    | Plan owner |
| D34 | 1   | The delivery per unit is built as PR 18, right after the delivery at the end. The former PRs 18 to 22 are now 19 to 23. Their branch names stay.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Proposed   |
| D35 | 2   | The native draft page has a model picker, and the model is saved on the draft: PATCH of a native draft accepts `cliModels`. A platform draft does not read the field, as before. PR 2 becomes backend and frontend. This adds to D26.                                                                                                                                                                                                                                                                                                                                                                               | Plan owner |
| D36 | 2   | The native draft page shows the output-language field of a platform draft. Whether a native turn honours the language is still decided by PR 9 or the parity review (D22).                                                                                                                                                                                                                                                                                                                                                                                                                                          | Plan owner |
| D37 | 2   | The picker for the primary repository starts with the repository the space marks as primary, otherwise with the first. The member can change it before creating.                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Plan owner |
| D38 | 2   | For PR 2: commits as validated slices land, a force-push with lease of the rebased PR 1 branch, a push of PR 2's branch, and its pull request against PR 1's branch. Asked again when the next PR starts.                                                                                                                                                                                                                                                                                                                                                                                                           | Plan owner |
| D39 | 2   | The browser learns the flag from the space detail response that `SpacePermissionsContext` polls every 15 seconds. The New Intent page reads the space from the list, which does not report the flag (D28), and makes no request of its own.                                                                                                                                                                                                                                                                                                                                                                         | Proposed   |
| D40 | 2   | The engine choice has two options, "Platform workflow" (preselected) and "Native AI-DLC". It is not offered on a New Intent page that asks for a release (`?release`), tests one (`?testRelease`) or starts from another intent (`?fromIntent`).                                                                                                                                                                                                                                                                                                                                                                    | Proposed   |
| D41 | 2   | In a space without a repository, the native choice shows a note and the create button is disabled. The backend would answer 400 `native_repository_required` (D30).                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Proposed   |
| D42 | 2   | The native draft page offers Claude Code only and selects it as soon as the runtime reports it available. A platform draft still needs an explicit pick.                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Proposed   |
| D43 | 2   | The model is shared state of the collaborative draft, like the output language, and the draft's auto-save sends it. The picker lists the Claude Code models the runtime reports and "Default — runtime", which removes the model. There is no free-text entry (T19).                                                                                                                                                                                                                                                                                                                                                | Proposed   |
| D44 | 2   | `cliModels` on PATCH: a model id sets the model of that CLI, `null` removes it, and a CLI left out keeps its model. The rules of the space setting apply, for every CLI it knows, so T2 needs no change here. A change is recorded on the timeline.                                                                                                                                                                                                                                                                                                                                                                 | Proposed   |
| D45 | 2   | The flag decides whether the engine choice is offered. It does not change a choice the member has made: a chosen native form stays when the flag reads disabled, and the server refuses the create with 409 `native_execution_disabled`. The browser's flag can lag (D31).                                                                                                                                                                                                                                                                                                                                          | Proposed   |
| D46 | 2   | Any member who may edit the draft may change its model. The space's model setting stays with the owner. The model id is held to the format rules of the space setting, not to the list the runtime reports. Confirmed by the plan owner on 2026-11-28.                                                                                                                                                                                                                                                                                                                                                              | Plan owner |
| D47 | 3   | The check for PR 3 is answered from AWS's documentation, which describes session storage and an EFS access point on one runtime and shows an example. The live proof is the dev apply of PR 3 with the variable on. If AgentCore refuses the combination there, PR 3 stops and is re-planned.                                                                                                                                                                                                                                                                                                                       | Plan owner |
| D48 | 3   | The storage stays on the core runtime, as planned. AgentCore gives the mount to every session of that runtime, so PR 6 also keeps the processes of platform intents away from it, with the Admin sandbox on or off. Whether that can be done is part of PR 6's check. No workspace is on the mount before PR 7. This adds to D2.                                                                                                                                                                                                                                                                                    | Plan owner |
| D49 | 3   | For PR 3: commits as validated slices land, a force-push with lease of the rebased PR 1 and PR 2 branches, a push of PR 3's branch, and its pull request against PR 2's branch. Asked again when the next PR starts.                                                                                                                                                                                                                                                                                                                                                                                                | Plan owner |
| D50 | 3   | The file system is regional, with elastic throughput. `kms_key_arn` encrypts it when set, the AWS managed key otherwise. It has no lifecycle policy and no backup (T25).                                                                                                                                                                                                                                                                                                                                                                                                                                            | Proposed   |
| D51 | 3   | One access point serves every space. Every file operation runs as user and group 1000, the image's `node` user, below the root directory `/aidlc` (mode 0700).                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Proposed   |
| D52 | 3   | The file system policy allows nobody. It denies root access, any access that does not use the access point, and access without TLS. The runtime role's own policy is the one grant: look up, mount and write through that access point. The runtimes of managed environments use the same role and security group. AgentCore does not mount the storage for them, but neither IAM nor the network keeps a process there from reaching the file system over NFS (T27).                                                                                                                                               | Proposed   |
| D53 | 3   | `nativeWorkspace` is `true` when `/mnt/aidlc` is an NFS mount whose root the runtime's user may write to. The runtime asks for the permission and writes nothing; the dev check writes the file. It asks at every call. No environment variable says it, so a runtime that inherits the core runtime's environment without the mount reports `false`.                                                                                                                                                                                                                                                               | Proposed   |
| D54 | 3   | The storage needs the runtime in network mode `VPC`. Another mode fails at plan time through a precondition in the AgentCore module, as for `enable_mcp_gateway`. The root module has no variable for the network mode, so the test covers the module.                                                                                                                                                                                                                                                                                                                                                              | Proposed   |
| D55 | 3   | Setting the variable back to `false` deletes the file system with every workspace on it. EFS has no deletion protection, and `deletion_protection` does not cover it (T26).                                                                                                                                                                                                                                                                                                                                                                                                                                         | Proposed   |
| D56 | 3   | Switching the storage off interrupts the core runtime. Terraform removes the storage before the runtime drops its entry, so every new session fails while that apply runs, and until the next apply if it stops halfway. `create_before_destroy` would turn the order round, but Terraform forces it onto the runtime's subnets, security group and role in every deployment. The order stays and is documented (T26). Found by the review of PR 3.                                                                                                                                                                 | Proposed   |
| D57 | 3   | The storage is on in dev and stays on, for native development. The plan owner set the variable for dev on 2026-11-29, not only for one plan. Until PR 3 is in `main`, a deploy of dev from `main` or from a branch without PR 3 removes the storage (D55) and interrupts new sessions while it runs (D56). The next deploy from a branch with PR 3 creates it again, empty.                                                                                                                                                                                                                                         | Plan owner |
| D58 | 4   | The space setting also names AI-DLC plugin sources, and plugins are in the first release. `plugins` in the AI-DLC source is a list of repositories and refs under the rules of the source. Since D84 the field is `nativeMethodology.settings.plugins`; it was `aidlcSource.plugins`. PR 4 builds the setting and its editor, PR 8 composes the plugins and records their commits, and PR 20 refreshes them. This settles T18 ([#916](https://github.com/aws-samples/sample-collaborative-ai-dlc/issues/916)).                                                                                                      | Plan owner |
| D59 | 4   | For PR 4: a rebase of the stack onto `main`, a force-push with lease of the rebased branches of PRs 1 to 3, commits as validated slices land, a push of PR 4's branch, and its pull request against PR 3's branch. Asked again when the next PR starts.                                                                                                                                                                                                                                                                                                                                                             | Plan owner |
| D60 | 4   | The setting is edited in a card on the General tab of the space settings, below Runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Plan owner |
| D61 | 4   | A repository is named in one of two ways. With `provider`, `repository` is a repository id as a space repository has it: `owner/name`, `gitlab:<host>/<path>` or a CodeCommit ARN. Without `provider`, it is a public HTTPS URL. The plan named `repository` and `ref` only; `owner/name` alone does not say which provider it is on.                                                                                                                                                                                                                                                                               | Proposed   |
| D62 | 4   | A space that set nothing takes upstream `awslabs/aidlc-workflows` at its newest stable release tag. The API fills that in and reports `isDefault: true`. `isDefault` says that neither a repository nor a ref is set; plugins do not change it. A `ref` without a repository pins upstream to that ref.                                                                                                                                                                                                                                                                                                             | Proposed   |
| D63 | 4   | The setting is one JSON property of the space; since D84 it is the methodology with its settings (D96). The existing `PUT /projects/{id}` saves it and replaces it as a whole; `null`, or a setting without content, removes it. The space detail response of a v2 space reports it; the space list does not. `isDefault` is part of the response only, and a save that sends it is refused. A new space is created without the setting. There is no new route and no Terraform change.                                                                                                                             | Proposed   |
| D64 | 4   | The flag hides the card and nothing else. The API reports and accepts the setting while the flag is off. A setting saved then takes effect once native is on.                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Proposed   |
| D65 | 4   | A public URL is `https` only, without credentials, query or fragment. Its host has letters, digits, `.` and `-`; any such host is accepted (T28). Its path has segments of letters, digits, `.`, `_`, `~` and `-`. It is stored in its canonical form, at most 500 characters long. A `ref` follows the existing rule for Git refs (`isSafeRef`). An unknown key is refused. T32 lists forms in use that these rules refuse.                                                                                                                                                                                        | Proposed   |
| D66 | 4   | A refused save is 400 `native_methodology_setting_invalid`; until D84 the code was `aidlc_source_setting_invalid`. It names the field of every issue, repeats no part of a refused value, and writes nothing, not even other fields of the request. The request log leaves the setting out. A stored value that no longer passes the rules is told apart from an unset one: the space detail shows the default and logs it, and prepare (PR 8) has to refuse it, not install upstream.                                                                                                                              | Proposed   |
| D67 | 4   | A space names at most 20 plugins. They are kept in the order given, which is the order PR 8 composes them in. A plugin needs a repository, and the same reference is named once in the list. Two spellings of one repository are not recognised, for example its URL with and without `.git`, or its id at a provider beside its URL. An empty `ref` means the same as for the source.                                                                                                                                                                                                                              | Proposed   |
| D68 | 4   | The card offers three sources: upstream, a repository of a connected provider, and a public HTTPS URL. The connected providers are those of the space's repositories. The picker is the searchable list of `GitRepoSelect`. It shows what the editing member can see (T30) and stays open after a pick. An edit belongs to the setting it started from: if that setting changes underneath, the edit is dropped, not saved over it.                                                                                                                                                                                 | Proposed   |
| D69 | 4   | From PR 5 on, a pull request is opened as a draft and is added to the GitHub stack #922 when it is opened. It stays a draft until the plan owner has tested it and says it is ready for review. PRs 1 to 4 were opened ready for review; the plan owner has tested each, and all four are in the stack. Decided on 2026-11-30, after PR 4 was handed over. This adds to D19.                                                                                                                                                                                                                                        | Plan owner |
| D70 | 5   | The image takes Bun 1.4.5, the newest release on 2026-11-30. AI-DLC names 1.4.4 as the minimum, and Bun describes 1.4.5 as a security release on top of 1.4.4.                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Plan owner |
| D71 | 5   | For PR 5: a rebase of the stack onto `main`, a force-push with lease of the rebased branches of PRs 1 to 4, commits as validated slices land, a push of PR 5's branch, and its pull request as a draft against PR 4's branch, added to the stack (D69). Asked again when the next PR starts.                                                                                                                                                                                                                                                                                                                        | Plan owner |
| D72 | 5   | PR 5 stays in the stack, on top of PR 4. Its change to the image depends on none of PRs 1 to 4, and platform intents use the same Bun, so it could go to `main` on its own. In the stack, the fix for CVE-2026-111497 reaches `main` only after PRs 1 to 4. The plan document, which exists only in the stack, is updated in the same pull request.                                                                                                                                                                                                                                                                 | Plan owner |
| D73 | 5   | The section of a PR ends with detailed testing steps for the checks the plan owner makes by hand, and the handover ends with the same steps. "Working on a PR" says what they contain. PR 5 is the first with them; the sections of PRs 1 to 4 stay as they are. Decided on 2026-11-30, after PR 5 was handed over.                                                                                                                                                                                                                                                                                                 | Plan owner |
| D95 | 4   | The methodology setting has two layers. `lambda/shared/native-methodology.js` knows `id` and `settings`, and which rules belong to which id. The rules of the AI-DLC source stay in `lambda/shared/aidlc-source.js` and know nothing of the envelope. Only `aidlc` exists, so the envelope calls those rules directly; a second methodology adds its id and its rules there (D91). Taken on 2026-12-01, with the nesting.                                                                                                                                                                                           | Proposed   |
| D96 | 4   | On a save, `id` left out means `aidlc`. Settings that are `null`, or that set nothing, mean the default of that methodology. The default methodology with its default settings removes the property, as `null` for the whole setting does. An unknown key of the envelope and an unknown id are refused, and the settings of an unknown id are not judged. The path of an issue in the settings starts with `settings.`. A response always carries `id`, and the settings with the default filled in.                                                                                                               | Proposed   |
| D97 | 4   | Nothing is migrated, because `aidlcSource` and the property `aidlc_source` were never on `main`. A save that still sends `aidlcSource` is not refused: the field is ignored, as every unknown field of a space save is. A stored value that is an AI-DLC source without the methodology around it reads as invalid (D66). The space settings have a card for the methodology `aidlc` and show none for an id they do not know.                                                                                                                                                                                      | Proposed   |
| D99 | 1   | `compose` on a native intent is refused in PR 1 and does not wait for PR 14. A direct API call otherwise spends model calls on a proposal that the draft cannot take (D25). Proposed with it: the answer is 409 `not_supported_for_native`, the code that PR 14 uses for every action a native intent does not support; the check comes before the mode is read, so it holds for every mode and does not read the flag; Start keeps `native_start_unavailable`, because PR 11 removes that refusal again; `compose-report-upload` is left to PR 14 (T12). Taken on 2026-12-02, after a review of PR 1 suggested it. | Plan owner |

## Methodology adapter

Added on 2026-12-01. A review of PR 1 asked whether the design allows another methodology than AI-DLC. Until then the plan spread what it knows about AI-DLC over the runtime commands, the orchestrator loop, the stage sync and the delivery. It now keeps that knowledge in one place, the adapter. Only the AI-DLC adapter is built; a second methodology is not planned (T41).

A native intent is the result of three choices that do not depend on each other:

| Choice         | Made                     | Stored                                                                               |
| -------------- | ------------------------ | ------------------------------------------------------------------------------------ |
| Execution mode | On the New Intent page   | `engine: "native"` on the intent (PR 1)                                              |
| Methodology    | In the space settings    | `nativeMethodology.id` on the space (PR 4), recorded on the intent by prepare (PR 8) |
| Coding CLI     | On the native draft page | `cli` and its model on the intent (PR 2)                                             |

The work is divided between the host and the adapter:

| The host keeps                                                       | The adapter takes over                                                                           |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Flag, draft, workspace storage, sandbox scope, checkout, credentials | The rules of its settings; install, update and plugins                                           |
| The run of the coding CLI, usage, MCP servers                        | Where a turn runs, and what the CLI is given for a start, an answer, a resume and a continuation |
| The orchestrator loop, gates, durable steps, cancel                  | Reading the end of a turn: a question, an approval, completion                                   |
| Stage rows, the graph writer, and the bounds a document must lie in  | Progress and documents, read from the methodology's own files; its document roots                |
| Commit, push and pull request                                        | Which unit is finished, and the commit that holds it                                             |

What the host asks an adapter, and the PR that builds each answer for AI-DLC:

| Question                                   | The adapter's answer                                                                                   | PR        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------ | --------- |
| What may a space set?                      | Rules that check, store and describe its settings                                                      | 4         |
| How is it installed and updated?           | What to fetch, what to run inside the workspace scope, what to copy, and what the installed version is | 8, 20     |
| Where does a turn run?                     | A directory in the workspace                                                                           | 9, 19     |
| What does a turn run?                      | What the CLI is given, and whether it continues the conversation or starts a new one                   | 9, 11, 12 |
| How did the turn end?                      | One of the five results below, with the question or approval to show                                   | 9, 11, 13 |
| How far is the work?                       | A tree of phases and stages with their states                                                          | 15        |
| Which documents were written?              | Its document roots, and the paths below them with artifact types                                       | 16        |
| Which unit is finished?                    | A checkpoint: the unit, the repository and the commit                                                  | 18        |
| How does it learn of further repositories? | A step the host runs at prepare                                                                        | 19        |

A turn ends with one of five results (D87):

| Result            | Meaning                                                                             | What the loop does                             |
| ----------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------- |
| `waiting`         | The methodology needs a member: a question, or an approval it requires.             | Opens a gate. The answer starts the next turn. |
| `continue`        | The CLI stopped, no member is needed, and the methodology's records show work left. | Starts the next turn, up to a limit.           |
| `done`            | The methodology's own records say the work is complete.                             | Ends the intent as succeeded and delivers.     |
| `failed`          | The CLI or the runtime failed.                                                      | Ends the intent as failed. Resume works.       |
| `needs-attention` | The adapter cannot tell which of the above happened.                                | Stops and leaves the intent to a member.       |

Decisions taken with this section, on 2026-12-01. Their numbers go on after D82, and the topics they add after T40. Those were the last ones of PR 6, the top of the stack on that day. D98 was added on 2026-12-02, and its number goes on after D97.

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Source     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| D83 | Native execution is split into a host, which knows no methodology, and one adapter per methodology. What is specific to AI-DLC lives in the AI-DLC adapter and in the rules of its settings, and nowhere else: the orchestrator, the Lambdas and the frontend name no file, state or command of AI-DLC. This makes other methodologies possible later. Only the AI-DLC adapter is built.                                                                                                                                                                                             | Plan owner |
| D84 | The methodology is chosen per space, in the setting `nativeMethodology` with `id` and `settings`. `settings` belongs to the adapter that `id` names; for `aidlc` it is the AI-DLC source. A space that set nothing has `aidlc` with its default, and an unknown id is refused. The property of the space is `native_methodology`, and a refused save is 400 `native_methodology_setting_invalid`. PR 4 builds it; before, the setting was `aidlcSource` on its own.                                                                                                                  | Plan owner |
| D85 | An intent records its methodology and the installed version at prepare and keeps both (D7). A later change of the space setting does not reach it, and the update of PR 20 stays within the intent's methodology.                                                                                                                                                                                                                                                                                                                                                                    | Proposed   |
| D86 | Install and update are divided. The host keeps what guards the platform: it resolves the setting, fetches with a brokered credential, runs every step inside the workspace scope, keeps the cache and writes the record on the intent. The adapter says what to fetch, what to run, what to copy and what the version is. D5 and D6 are the AI-DLC adapter's answers.                                                                                                                                                                                                                | Proposed   |
| D87 | A turn ends with `waiting`, `continue`, `done`, `failed` or `needs-attention`. When the CLI has exited, the adapter reads the result from the methodology's own records. `done` needs evidence of completion from those records, and an end the adapter cannot read is `needs-attention`. The adapter also says for each turn whether it continues the conversation or starts a new one: a new conversation is a normal way to run a turn, not only a fallback.                                                                                                                      | Proposed   |
| D88 | Progress and documents reach the host in neutral shapes: a tree of phases and stages with states, and a list of paths with artifact types. The host writes stage rows and ingests artifacts from those. The mapping from AI-DLC's state file and document paths belongs to the AI-DLC adapter. The paths lie below the document roots of D98.                                                                                                                                                                                                                                        | Proposed   |
| D89 | Local commits in a workspace are allowed, whether the CLI, the methodology or the engine makes them. Prepare records the commit each repository starts on. Delivery covers everything since that commit: the local commits and what is not committed. "No changes" means neither. Only the engine pushes (D9).                                                                                                                                                                                                                                                                       | Proposed   |
| D90 | A finished unit reaches the host as a checkpoint: the unit, the repository and the commit that holds it. Delivery per unit (PR 18) pushes checkpoints, so what a unit delivers does not depend on what later turns leave in the working tree.                                                                                                                                                                                                                                                                                                                                        | Proposed   |
| D91 | An adapter is one module of plain functions in `lambda/agentcore/`, with the rules of its settings in `lambda/shared/`. There is no registry, and nothing is loaded at run time. A function is added when a PR needs it for AI-DLC, not before. The contract is drawn from one methodology, so it may change when a second one comes (T41).                                                                                                                                                                                                                                          | Proposed   |
| D92 | The names stay as they are: the mount `/mnt/aidlc`, the access point root `/aidlc`, the cache directory `aidlc-cache`, the conversation store `.aidlc`, the label "Native AI-DLC" and the branch names. They carry the product's name, or name the one methodology there is (T42, T43).                                                                                                                                                                                                                                                                                              | Proposed   |
| D93 | PRs 1 to 6 keep their code, except PR 4, whose setting is nested now (D84). The plan is rewritten on PR 1's branch, and the stack is rebased on it.                                                                                                                                                                                                                                                                                                                                                                                                                                  | Plan owner |
| D94 | For this change: a rebase of the stack onto `main`, a commit of the plan on PR 1's branch and of the nested setting on PR 4's, a force-push with lease of all six branches, and new texts for the pull requests #910 and #950.                                                                                                                                                                                                                                                                                                                                                       | Plan owner |
| D98 | An adapter names its document roots: directories in the intent's workspace where its methodology keeps documents, in a repository or beside the repositories. The host reads a document only below a named root. It refuses a root or a path outside the workspace, a path that leaves through a symbolic link, and anything in a directory the platform keeps for itself: the conversation store `.aidlc` and the Git metadata of a checkout. Delivery stays within the repositories (T44). Taken on 2026-12-02, after a review found that PR 16 and PR 19 contradicted each other. | Plan owner |

## Workspace layout

```text
/mnt/aidlc/                                  EFS mount on the runtime
  spaces/<projectId>/
    aidlc-cache/<commit>/                    the AI-DLC adapter's cache: packaged AI-DLC, per source commit
    intents/<intentId>/                      the workspace, same layout as /mnt/workspace today
      .aidlc/                                CLI conversation store; never committed
      <owner>/<repo>/                        repository checkouts; one is primary
```

The layout belongs to the host. An adapter gets one cache directory per space, outside every workspace; `aidlc-cache` is the AI-DLC adapter's. The names stay as they are (D92). Inside a workspace the host keeps the conversation store and the Git metadata of the checkouts for itself. A methodology may keep documents in a repository or beside the repositories, and its adapter names those places as document roots (D98). Delivery covers the repositories only.

## Rules for every PR

- **Flag off means no change.** Each PR has a criterion that proves platform intents behave as before.
- **No new tables, queues or Lambdas.** New code is runtime commands, one orchestrator module, one adapter module and shared helpers.
- **Methodology knowledge stays in the adapter.** The orchestrator, the Lambdas and the frontend name no file, state or command of a methodology; they work with what the adapter reports (D83). A PR that needs something from AI-DLC adds it to the AI-DLC adapter.
- **Durable steps.** Native adds new step names prefixed `native-`. Existing names and their order stay untouched.
- **Authorization.** Every new route and command gets a test for denied access as well as success.
- **Branch code is reference material.** Nothing is copied from `feat/native-aidlc-execution` without review. The modules worth reading are named per PR.
- **Deploying to dev.** Dev is deployed only with `./scripts/deploy-terraform.sh dev` and `./scripts/deploy-frontend.sh dev`. Nothing reaches dev any other way: no direct `terraform apply`, no manual upload.
- **Dev environment.** Dev runs `main`. D57 says what a deploy from `main` does to dev's workspace storage while PR 3 is not merged.
- **Validation.** The checks in `AGENTS.md` apply. Each PR names its focused test projects.

## Branches

The PRs are stacked in the order of the sequence table.

- **One branch per PR.** A branch is named `feat/native-<description>`. The first starts from `main`. Each later one starts from the branch of the PR before it.
- **Pull request base.** A pull request targets the branch below it, so it shows only its own change. The first targets `main`.
- **Draft first.** A pull request is opened as a draft. It stays a draft until the plan owner has tested it and says it is ready for review (D69).
- **Stack on GitHub.** The pull requests form one stack on GitHub, number 922. A new pull request is added to the top of it when it is opened (D69).
- **Rebase before working.** Work on a branch starts with a rebase of the stack onto the current `main`. `main` is never merged into a branch.
- **Merge order.** PRs merge into `main` bottom first. The next branch is then rebased onto `main`, and its pull request targets `main`.
- **Pushed branches.** A rebase rewrites a branch that was already pushed. Its next push is `git push --force-with-lease`.
- **No worktrees.** All work happens in the one checkout, by switching branches.

```sh
# Before working: move the whole stack onto the current main.
git fetch origin
git switch <top branch of the stack>
git rebase --update-refs origin/main

# Start the next PR on top of the stack.
git switch -c feat/native-<description>

# After opening the pull request: add it to the top of the stack on GitHub.
# Its base has to be the branch of the pull request that is the top so far.
echo '{"pull_requests": [<number>]}' |
  gh api --method POST repos/aws-samples/sample-collaborative-ai-dlc/stacks/922/add --input -
gh api repos/aws-samples/sample-collaborative-ai-dlc/pulls/<number> --jq .stack

# After the bottom PR is merged: take its commits out of the stack.
git fetch origin
git switch <top branch of the stack>
git rebase --update-refs --onto origin/main <merged branch>
```

`--update-refs` moves every branch of the stack in the same run.

The call that adds to the stack is from the REST reference of `github/gh-stack`. Both calls were run for PR 5 on 2026-11-30: the first put pull request #953 at position 5 of the stack, and the second read that back.

## Working on a PR

One PR is worked on at a time, in the order of the sequence table. The checkout is shared, so two sessions at once would collide. A session starts with one instruction: work on PR `<n>` of this document.

1. **Read** this document in full, then `AGENTS.md`.
2. **Rebase and branch** as described under "Branches".
3. **Settle the details** with the plan owner before building. Ask; do not assume. Add each decision to the decisions table.
4. **Do the PR's check first**, if "Checks to do first" lists one, and report the result before building on it.
5. **Build** the PR's scope and nothing else.
6. **Validate** as `AGENTS.md` and the PR's "Verify" line say.
7. **Update this document.** Tick the criteria that are met, record what changed, add every open topic that came up, and write the testing steps at the end of the PR's section.
8. **Hand over** to the plan owner: what ran, what passed, what is left. The handover ends with the testing steps. Commit, push and the pull request happen when the plan owner says so. The pull request is opened as a draft and added to the stack on GitHub, as "Branches" says.

The testing steps cover every check that is left to the plan owner, the dev check among them. They can be followed without reading the rest of the section (D73):

- **What to deploy.** The branch and the deploy commands, in their order. The handover also names the head commit.
- **Every command.** Ready to paste, in the order to run it, from the repository root, without comments inside the command.
- **What to expect.** For each step, what a command prints or what a page shows. Where it helps, what a failure looks like and what it means.
- **In the browser.** The page, the actions, and the screenshots the pull request needs.
- **Afterwards.** What to put back in dev, and what to send back so that the criteria can be ticked.
- **Not run.** Which of the steps the session could not try itself.

A PR without such a check says so in the same place.

## Sequence

| #   | PR                                         | Branch                             | Area               | Depends on |
| --- | ------------------------------------------ | ---------------------------------- | ------------------ | ---------- |
|     | **A. Hidden foundations**                  |                                    |                    |            |
| 1   | Flag and `engine` on intents               | `feat/native-flag-and-engine`      | backend            |            |
| 2   | New Intent choice and the native draft     | `feat/native-new-intent-choice`    | backend, frontend  | 1          |
| 3   | Workspace storage and runtime capability   | `feat/native-workspace-storage`    | Terraform, runtime |            |
| 4   | Methodology setting per space              | `feat/native-aidlc-source`         | backend, frontend  | 1          |
|     | **B. Runtime building blocks**             |                                    |                    |            |
| 5   | Bun version in the image                   | `feat/native-bun-version`          | image              |            |
| 6   | Sandbox scope for a workspace              | `feat/native-sandbox-scope`        | runtime            | 3          |
| 7   | Prepare: directory and checkout            | `feat/native-prepare-workspace`    | runtime            | 3          |
| 8   | Install the methodology into the workspace | `feat/native-install-aidlc`        | runtime            | 4, 5, 6, 7 |
| 9   | Turn with Claude Code                      | `feat/native-claude-turn`          | runtime            | 6, 8       |
|     | **C. First end-to-end run in dev**         |                                    |                    |            |
| 10  | Intent page for a native intent            | `feat/native-intent-page`          | frontend           | 2          |
| 11  | Orchestrator loop: start, answer, finish   | `feat/native-orchestrator-loop`    | orchestrator       | 9, 10      |
| 12  | Resume after a failed turn                 | `feat/native-resume-failed-turn`   | backend            | 11         |
|     | **D. Full experience**                     |                                    |                    |            |
| 13  | Structured questions from question files   | `feat/native-structured-questions` | runtime, backend   | 11         |
| 14  | Stage actions refused for native           | `feat/native-refuse-stage-actions` | backend, frontend  | 11         |
| 15  | Stage sync: plan and stage rows            | `feat/native-stage-sync`           | all                | 14         |
| 16  | Artifacts and graph                        | `feat/native-artifacts-graph`      | runtime            | 11         |
| 17  | Delivery at the end                        | `feat/native-delivery`             | runtime, backend   | 11         |
| 18  | Delivery per unit                          | `feat/native-delivery-per-unit`    | all                | 15, 17     |
| 19  | Several repositories with a primary        | `feat/native-multi-repo`           | all                | 17         |
| 20  | Update the methodology on a running intent | `feat/native-update-aidlc`         | all                | 11         |
|     | **E. Release**                             |                                    |                    |            |
| 21  | Managed environments                       | `feat/native-managed-environments` | environments       | 3, 11      |
| 22  | Cleanup on deletion                        | `feat/native-cleanup-on-deletion`  | backend, runtime   | 11         |
| 23  | Admin switch and documentation             | `feat/native-admin-switch`         | frontend, docs     | all above  |

Each branch is based on the branch in the row above; the first is based on `main`. "Depends on" names the PRs a PR builds on. It matters only when the order changes. Work after the release is listed under "Open topics".

---

## A. Hidden foundations

### PR 1: Flag and `engine` on intents

Backend only. Nothing visible in the UI.

- **Scope:** one shared reader for the flag in `lambda/shared/`, modelled on `fetchPlatformStageSkipping` in `lambda/intents/index.js`. `engine` accepted on intent creation and stored on the execution row. `nativeExecution` on the project detail response so the browser can learn the flag. Read permission for the parameter on the Lambdas that read it. This document is committed with this PR.
- **Built:** the reader and the engine helpers are in `lambda/shared/native-execution.js`. The intents and projects Lambdas read the flag; the orchestrator does not need it yet. An independent review of the change led to D31.
- **Reviewed again** on 2026-11-27, after the rebase onto `main` at d3a4e4f6. No defect was found and no code changed. The review recorded the first version of D32, T15, T16, the addition to T13 and the note on PR 2, and added the `shared` project to the Verify line.
- **Changed by D33** on 2026-11-27: a native create makes the PR-strategy check again (D32). Both create paths share one helper in `lambda/intents/index.js`.
- **Rebased** on 2026-11-27 onto `main` at 6da09a64, together with PR 2. #838 had added `role` to `handleCreateIntent` at the place where PR 1 put its create helpers. Both are kept; no other commit conflicted.
- **Changed after #764** on 2026-11-30, with the rebase for PR 5. #764 added the lane sync policy of a space to what a platform draft snapshots. The test that compares the two snapshots failed on the rebased branch, and a native draft now snapshots the policy as well (D22). Native has no unit lanes (T5), so no native code reads the value.
- **Reviewed** on 2026-12-01 by a maintainer, who found nothing in the code and asked whether the design allows another methodology than AI-DLC. `engine` and `primaryRepo` name no methodology, so the code of PR 1 stays. The plan was rewritten around a methodology adapter (D83 to D94). The stack was rebased onto `main` at 0ed54083 first. One commit conflicted, in PR 2: #955 had added `importing` to two conditions in `NewIntentPage.tsx` that PR 2 changes, and both are kept.
- **Reviewed again** on 2026-12-01, after the rewrite, by two maintainers. They agreed with the adapter and asked for two changes, which were made on 2026-12-02:
  - **Documents.** PR 19 said that records beside the repositories need a change of the adapter only, and PR 16 said that the host refuses a document outside the repositories. An adapter now names its document roots, and the host checks that a document lies below one and inside the workspace (D98). Delivery keeps to the repositories, which leaves T44 open.
  - **Compose.** `compose` on a native draft still reached the composer when called through the API directly (T12). It is refused now, with the code that PR 14 uses (D99). The test shows first that the same request on a platform draft reaches the composer.
  - **Rebase.** The stack was rebased onto `main` at 7af2d382 first. No commit conflicted.

Acceptance criteria:

- [x] A missing parameter, a read failure and any value other than `enabled` all count as disabled.
- [x] Flag disabled: creating an intent with `engine: "native"` returns 409 `native_execution_disabled` and writes nothing.
- [x] Flag enabled: the same request stores a draft, and the intent's API responses carry `engine: "native"`.
- [x] A request without `engine` behaves exactly as today. The existing creation tests pass unmodified.
- [x] A native draft stores title, prompt, the repositories, the primary repository and the base branches. Workflow, scope, release and stage-skip inputs are rejected with 400 (D25).
- [x] A native create whose space cannot honour its PR strategy returns 409 `PR_STRATEGY_UNSUPPORTED` and writes nothing, as a platform create does. Added by D32.
- [x] The attachment routes work on a native draft as on a platform draft.
- [x] A native draft takes every repository of the space. `primaryRepo` is one of them and is required when the space has several. Otherwise 400. Changed by D21; the criterion was "exactly one repository until PR 19".
- [x] `engine` cannot be changed after creation.
- [x] Starting a native draft returns 409 `native_start_unavailable`. PR 11 removes this.
- [x] Composing a native intent returns 409 `not_supported_for_native`, in every mode and whatever the flag says. Nothing is written, and nothing reaches the composer. Added on 2026-12-02 (D99); it was T12, planned for PR 14.
- [x] If a native execution ever reaches the orchestrator, it fails closed and never loads a stage plan.
- [x] The project detail response reports `nativeExecution`. A non-member still gets 403.
- [x] Terraform changes are limited to the read permission. No variable, no environment wiring.
- [x] Dev check: with the parameter set to `enabled`, the create request stores a native draft; with the parameter removed, it returns 409. Done by the plan owner on 2026-11-27 with this branch deployed to dev, before the merge. The parameter was removed again afterwards.

Verify: `npx vitest run --project=shared --project=intents --project=projects --project=v2-orchestrator`. In dev, set the parameter with `aws ssm put-parameter` and repeat the create request.

### PR 2: New Intent choice and the native draft

- **Scope:** `NewIntentPage.tsx` offers the engine choice when the project reports the flag as enabled. `IntentComposePage.tsx` shows a native draft as CLI, model and Start. Since D35, the model is a picker and PATCH of a native draft accepts it.
- **Note from PR 1:** the draft's auto-save (`useCollaborativeIntentDraft.ts`) sends `composedGrid` and `skipStageIds` with every save. A native draft refuses both, even as `null` (D25), so its auto-save must send title, prompt and conversation language only. Since D35 it also sends the models.
- **Built:** the flag reaches the pages through `SpacePermissionsContext` (D39). The collaborative draft hook knows a native draft from the intent it is seeded with and sends title, prompt, models and conversation language for it. The model change is `patchCliModels` in `lambda/shared/cli-models.js`, routed by `handleUpdateIntent`, and `updateExecution` gained `cliModels`. The details settled in this PR are D35 to D46.
- **Reviewed** independently on 2026-11-27. No defect in the platform paths was found. The review led to D45 and D46, to `cliModels` moving the draft revision in `updateExecution`, and to tests for a lagging read of the draft row, for a member who joins a draft a peer already filled, and for a save that outlives its document.
- **Known limit:** a native draft whose shared document was filled before this PR has no model in that document. Its page shows "Default — runtime" while the draft still holds the space's model, until a member picks a model. Only drafts created through the API and opened in the browser before this PR are affected.
- **Tests:** the existing tests of the New Intent page are unmodified. In `IntentComposePage.test.tsx`, the stand-in for the draft hook gained `cliModels` and `setCliModel`; the existing tests themselves are unmodified. The engine choice has its own file, `NewIntentPage.native.test.tsx`.

Acceptance criteria:

- [x] Flag disabled: the New Intent page renders exactly as today, with no engine control in the DOM. Existing tests pass unmodified.
- [x] Flag enabled: the member can choose "Native AI-DLC". Workflow, scope, release and stage selection disappear for that choice.
- [x] Attachments and tracker-issue import work for a native intent exactly as for a platform intent.
- [x] In a space with several repositories, the member picks the primary repository for a native intent. Moved here from PR 19 by D21: the backend requires `primaryRepo` in such a space.
- [x] Creating sends `engine: "native"`, and `primaryRepo` when the space has several repositories, and opens the draft. Sparse checkout is not offered for a native intent (T11).
- [x] The native draft page shows CLI (Claude Code only), model and Start. It shows no stage grid, no compose actions and no permanent loading skeleton.
- [x] Pressing Start shows the backend's message while Start is unavailable.
- [x] The compose page of a platform draft is unchanged.
- [x] The model picker lists the Claude Code models the runtime reports. A pick reaches every member on the draft and is saved with the draft. Added by D35.
- [x] PATCH of a native draft sets or removes a model per CLI, under the rules of the space setting. An invalid value is 400 and writes nothing. A viewer and a non-member get 403. A platform draft keeps its models. Added by D35.
- [x] Dev check: with the flag enabled, the New Intent page offers the choice, a native draft opens with CLI, model and Start, and Start shows the backend's message. With the flag removed, the choice is gone. Done by the plan owner on 2026-11-28 with this branch deployed to dev. The screenshots in pull request #921 show the New Intent page with the flag off and on, a native draft open in two browsers, and the refused Start.

Verify: `npm --prefix frontend test`, `npm --prefix frontend run build`, `npx vitest run --project=shared --project=intents`. In dev, flip the flag and reload.

### PR 3: Workspace storage and runtime capability

- **Scope:** Terraform variable `enable_native_workspace_storage`, default `false`. When `true`: one encrypted EFS file system, mount targets in the runtime's subnets, one access point, and a second filesystem entry on the core runtime at `/mnt/aidlc`. The runtime's `capabilities` command reports `nativeWorkspace`.
- **Check first:** AgentCore must accept session storage and an EFS access point on the same runtime. The API allows up to five filesystem entries; the combination is untested. If it is refused, stop and re-plan.
- **Check, done on 2026-11-28:** AWS documents the combination. The developer guide's page on [file system configurations](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-filesystem-configurations.html) says session storage and a file system of your own can be combined on one runtime, and shows an example with both. It is not tried live, because the session that built this PR had no access to dev. The plan owner chose to build on the documentation (D47).
- **Live proof on 2026-11-29:** the plan owner applied this branch to dev with the variable on. Sessions of the core runtime have the access point mounted at `/mnt/aidlc` since then. The module always sends the session storage entry with it, so AgentCore accepted both on one runtime. Whether session storage still works beside it is the platform intent criterion below, which is open.
- **Reference:** the EFS parts of `terraform/modules/compute/native-runs/main.tf` on the branch.
- **Built:** the resources are in `terraform/modules/compute/agentcore/native-workspace-storage.tf`, and the runtime's second entry is in that module's `main.tf`. The check of the mount is `nativeWorkspaceAvailable` in `lambda/agentcore/native-workspace.js`. The details settled in this PR are D47 to D56.
- **Reviewed** independently on 2026-11-28. The review found that switching the storage off removes it before the runtime stops mounting it (D56). It also found that a process with the runtime role's credentials can reach the file system over NFS without the mount (T27). Where this section and D53 said more than was checked, they are corrected. The review found no change for a deployment that leaves the variable off, apart from the new image.
- **Tests:** `terraform/tests/native-workspace-storage.tftest.hcl` runs in the Terraform workflow. It plans with mock providers, and the Terraform criteria ticked below rest on it. The apply to dev on 2026-11-29 was the first to AWS. One existing test in `capabilities.test.js` compares the whole response of `capabilities`, so it gained the new field.

Read from AWS's documentation on 2026-11-28. All but the first point are on that page:

- **Update in place.** Adding the entry gives the runtime a new version and keeps its ARN. The CloudFormation reference of the runtime says that the property updates without interruption and that only the runtime's name forces a replacement.
- **Limits.** A runtime takes one session storage and at most two EFS access points. A mount path is one level below `/mnt`.
- **Shared by every session.** Every session of the runtime gets the same mount. This led to D48.
- **A failed mount fails the invocation.** `InvokeAgentRuntime` then returns HTTP 424, after up to 30 seconds (T24).
- **Mounted with the invocation.** The mount is not there while the container starts, so the runtime looks for it at every call (D53).
- **Not on Instances.** A runtime on the Instances compute type takes neither session storage nor an EFS access point. This matters for PR 21.
- **Session storage and a new runtime version.** The page says session storage is reset when the runtime version changes. Switching the variable is such a change, and so is every deploy of a new image. The comment in the module's `main.tf` records the opposite from a field observation. This is older than this PR and was not checked here.

One thing is not in AWS's documentation. The notes of the old branch say AgentCore refuses a runtime whose role lacks `DescribeAccessPoints` and `DescribeMountTargets`, so the role gets both.

Acceptance criteria:

- [x] Variable `false`: a test in `terraform/tests/` asserts no EFS resources and the same single filesystem entry as today. Split from the next criterion by PR 3.
- [ ] Variable `false`: a plan against an existing deployment shows no storage resource and no change to the runtime's filesystem entries. Dev check. Changed by PR 3; the criterion was "shows no change", and this PR changes the runtime's code, so the plan shows a new image. Compared without AWS on 2026-11-28: with the variable off and the runtime's code left as it was, the plans that the AgentCore module's existing tests print are the same before and after the Terraform change, apart from the random ids of the mock providers.
- [x] Variable `true` with network mode `VPC`: the plan adds the file system, the mount targets, the access point and the runtime entry.
- [x] NFS is reachable only from the runtime's security group. The runtime role may mount and write only that access point.
- [x] Variable `true` with another network mode fails at plan time with a clear message.
- [x] After apply in dev, `capabilities` reports `nativeWorkspace: true`, and a file written in one session is readable in a new session. Done by the plan owner on 2026-11-29 with this branch deployed to dev. `capabilities` in a new session answered `nativeWorkspace: true`. A command in a second session wrote a file below `/mnt/aidlc`, and a command in a third session read it and removed it. The first command ran as `node` (uid 1000). The mount's root belongs to `node` with mode 0700, as the access point sets it.
- [x] Without the storage, `capabilities` reports `nativeWorkspace: false`.
- [ ] A platform intent still runs end to end in dev after the apply.
- [ ] Dev check: how long the first invocation of a new session takes, with the storage and without it. The result is recorded here. Added by PR 3 for T24. With the storage: about 10 seconds for `capabilities` in a new session, one sample on 2026-11-29, by the shell's clock around the AWS CLI call. Without the storage: not measured. Dev keeps its storage (D57), so the baseline needs a deployment without it.
- [ ] Dev check: a second plan right after the apply shows no change. Added by the review of PR 3.
- [ ] Dev check: what new sessions do while the storage is switched off again. Added by the review of PR 3 for D56. Not run on 2026-11-29: dev keeps its storage (D57). It stays open with T26.
- [x] `terraform/environments/dev.tfvars.example` documents the variable.

Verify: `terraform -chdir=terraform fmt -check -recursive`, `terraform -chdir=terraform test -filter=tests/native-workspace-storage.tftest.hcl`, `npx vitest run --project=agentcore`, review of the saved plan before apply.

Dev check, after a plan with the variable on, the review of the plan, and `--phase apply`. The variable is set for the environment, or passed for one plan with `./scripts/deploy-terraform.sh dev --phase plan --var enable_native_workspace_storage=true`:

- **Capability.** Invoke the runtime's `capabilities` command with `aws bedrock-agentcore invoke-agent-runtime`, as `scripts/phaseb.sh` invokes its commands. The browser's API does not pass `nativeWorkspace` on yet. The check on 2026-11-29 sent the payload `{"command":"capabilities","agentSandbox":{"enabled":false}}`.
- **Shared file.** Run a shell command in a session with AgentCore's `InvokeAgentRuntimeCommand`. One session writes a file below `/mnt/aidlc`, and a session with another id reads it. The command runs as `node` and sees the mount. AWS CLI 2.33.15 has no command for this operation, so the check on 2026-11-29 called it through the AWS SDK for JavaScript that the repository installs.
- **Switching off.** A deploy without the variable removes the storage again, and new sessions fail while it runs (D56). Do it when no intent is running. If the apply stops halfway, run it again. Dev keeps the variable since D57, so this is not done there.

### PR 4: Methodology setting per space

- **Scope:** space setting `nativeMethodology` with `id` and `settings` (D84), stored like the other space settings in `lambda/projects/index.js`. `id` names the methodology; `aidlc` is the only one and the default. `settings` belongs to that methodology: for AI-DLC it is the AI-DLC source with `repository` and `ref`, and since D58 with `plugins`, a list of repositories and refs. A section in the space settings UI, shown only when the flag is enabled. Until 2026-12-01 the setting was `aidlcSource`, the AI-DLC source on its own.
- **Settled when this PR started**, on 2026-11-29. The plan owner decided that the setting names plugin sources (D58), how PR 4 is committed and pushed (D59), and where the card goes (D60). D61 to D68 are the details proposed for the rest.
- **Rebased** on 2026-11-29 onto `main` at 4679f40b, together with PRs 1 to 3. No commit conflicted. `main` had gained the design-system guard of #860 (`frontend/src/test/dsGuards.test.ts`), so the card follows `docs/development/ui-conventions.md`, not the older classes of its neighbours.
- **Built:** the setting has two layers (D95). `lambda/shared/native-methodology.js` knows the envelope: `normalizeNativeMethodology` checks `id` and hands `settings` to the rules of that methodology, `parseStoredNativeMethodology` reads the stored property, and `describeNativeMethodology` fills in the default for a response. `lambda/shared/aidlc-source.js` holds the rules of the AI-DLC source: `normalizeAidlcSource` checks it, and `describeAidlcSource` fills in its default. `lambda/projects/index.js` checks the setting before the first write of a save, stores it as the property `native_methodology`, and reports it on the space detail response. The card is `frontend/src/components/project-settings/AidlcSourceCard.tsx`. `GeneralTab.tsx` renders it when `SpacePermissionsContext` reports the flag (D39) and the space response carries a setting whose methodology is `aidlc`. The connections of a space moved from `SourceControlBindingSection.tsx` into `sourceControlConnections` in `frontend/src/services/sourceControl.ts`, which both now use.
- **Found while building:** the URL parser of Node lets a host through that contains `$`, backticks or `=`. The rules limit the host to letters, digits, `.` and `-`, because PR 8 passes the URL to `git clone`.
- **Nothing reads the setting yet.** Prepare resolves and clones it in PR 8.
- **Tests:** `lambda/shared/test/native-methodology.test.js` covers the envelope and the stored property, and `lambda/shared/test/aidlc-source.test.js` the rules of the AI-DLC source. The block "Methodology setting of a space" in `lambda/projects/test/projects.test.js` covers the API against the test graph, for every role. `AidlcSourceCard.test.tsx` and `GeneralTab.native.test.tsx` cover the card and the flag, and `sourceControlConnections.test.ts` the moved helper. `GitRepoSelect.test.tsx` and `safe-event-logger.test.js` gained tests. No test from before PR 4 changed.
- **Reviewed** independently on 2026-11-29, backend and frontend apart. Neither review found a way to store a value that is unsafe for `git clone`, a gap in the authorization, or a change for platform intents. What they led to:
  - **Stored length.** The limit applied to the URL as sent. An internationalised host is longer in its stored form, and such a setting was saved and then read as unset. The limit now holds for the stored form.
  - **Refused stored value.** A stored value that no longer passes the rules read as upstream. The reader now tells it apart (D66).
  - **Request log.** With the event log switched on, a refused URL with a credential was written to the log. The log now leaves the setting out.
  - **Picker.** The card was the first user of `GitRepoSelect` for one repository. That mode had no search and did not say when the list was cut at 1,000. Both modes now share one list, with radio buttons for one repository. The list stays open after a pick (D68).
  - **Stale edit.** An edit started on the cached space could be saved over a newer setting and remove a saved plugin (D68).
  - **Plan.** D63, D65 and D67 said less than the code does; T28 is wider; T32 and four notes for PR 8 are new.
- **Nested** on 2026-12-01 (D84, D93). The setting was `aidlcSource`, the AI-DLC source on its own, with the property `aidlc_source` and the error `aidlc_source_setting_invalid`. It is now the `settings` of the methodology `aidlc` inside `nativeMethodology`. What changed and what did not:
  - **Rules of the AI-DLC source.** Unchanged. Only the reader of the stored property moved from them into the envelope.
  - **Envelope.** New, with D95 and D96. It refuses an id other than `aidlc` and does not judge the settings of such an id.
  - **Card.** It looks and behaves as before. It sends and reads its settings inside the methodology, and it puts the paths of a refused save, which now start with `settings.`, into the words of the form as before.
  - **Request log.** It leaves `nativeMethodology` out, as it left `aidlcSource` out (D66).
  - **No migration** (D97). The former field was never on `main`. A space in dev that saved a source with the earlier build keeps a property `aidlc_source` that nothing reads, and it reports the default until the setting is saved again.
  - **Checks.** `npx vitest run --project=shared --project=projects`, the frontend suite and the frontend build passed. The dev check was open again until the plan owner repeated it on 2026-12-01.

Acceptance criteria:

- [x] Unset: the API returns the default (methodology `aidlc`, upstream repository, newest stable release tag) and marks it as the default.
- [x] The repository can be picked from the space's connected providers or entered as a public HTTPS URL.
- [x] `ref` accepts a tag, a branch or a commit. Empty means the newest stable release tag of that repository. PR 4 stores the empty `ref`; what it resolves to is PR 8's.
- [x] A URL containing credentials is rejected. Neither the answer nor the request log repeats the URL.
- [x] The same roles that may change other space settings may change this one. A member can read it. A non-member gets 403.
- [x] Saving does not contact the repository. Resolution to a commit happens in PR 8.
- [x] Flag disabled: the section is not rendered.
- [x] An unknown methodology id is refused. The projects Lambda and the settings page keep no rule of the AI-DLC source themselves; they use the rules of the methodology that `id` names (D83, D84).
- [x] A setting that is an AI-DLC source without a methodology around it, as the earlier build of this PR sent and stored it, is refused on a save and reads as invalid from the property (D97). Added with the nesting.
- [x] The setting names plugin sources under the rules of the source: at most 20, in the order given, the same reference once. Added by D58.
- [x] A refused save writes nothing, not even the other fields of the same request. Added by PR 4.
- [x] The space list, a v1 space and a save that does not send the setting are as before. The existing tests of the projects Lambda and of the space settings pass unmodified. Added by PR 4 for the rule "flag off means no change"; the one change with the flag off is the new field on the space detail response (D64).
- [x] Dev check: with the flag enabled, the General tab of the space settings shows the card. A source and a plugin can be saved and are still there after a reload. A member who is not an Owner sees them and cannot change them. With the flag removed, the card is gone. Done by the plan owner on 2026-12-01, after the nesting, with the top of the stack deployed to dev: by the plan owner's report, every step at the end of this section showed what it should. The card looks as before, and it saves and loads through `nativeMethodology`. First done on 2026-11-30, with the build that had `aidlcSource`. The screenshots in pull request #950 are from that first check and show the card for an unset space, a plugin by URL, the repository list of a connected provider, and a saved source with a plugin. The steps are at the end of this section.

Verify: `npx vitest run --project=shared --project=projects`, `npm --prefix frontend test`, `npm --prefix frontend run build`. In dev, set the flag and open the space settings.

Testing steps for the dev check, which is the check left to the plan owner (D73). Run them from the repository root, in a shell with AWS credentials for dev. The session that nested the setting has no access to dev, so the plan owner ran them, on 2026-12-01 with the top of the stack deployed, and reported that every step showed what it should. The tests named above cover the same paths without a deployment.

1. **Deploy** the top of the stack, which contains this PR. Deploying `feat/native-aidlc-source` itself would take the image of PRs 5 and 6 away from dev.

   ```sh
   git fetch origin
   git switch feat/native-sandbox-scope
   git pull --ff-only
   ./scripts/deploy-terraform.sh dev --phase plan
   ```

   Expect the Lambdas that hold `lambda/shared` with a new package, and the image of the core runtime with a new tag, because it holds `lambda/shared` as well. No storage resource is added or removed (D57). If the plan removes the file system, do not apply it: the removal deletes every workspace (D55). After the review of the plan:

   ```sh
   ./scripts/deploy-terraform.sh dev --phase apply
   ./scripts/deploy-frontend.sh dev
   ```

2. **The flag.** Look whether it is on, and switch it on.

   ```sh
   export AWS_PAGER=""
   export AWS_REGION=us-east-1
   aws ssm get-parameter --name /collaborative-ai-dlc/dev/native-execution --query Parameter.Value --output text
   aws ssm put-parameter --name /collaborative-ai-dlc/dev/native-execution --type String --value enabled --overwrite
   ```

   The first command prints `enabled`, or it fails with `ParameterNotFound` when the flag is off. Remember which, for step 6. The second prints the `Version` and the `Tier` of the parameter. An open space page learns the flag within about a minute and a quarter (D31, D39).

3. **The card.** In the browser, as an Owner of a v2 space, open the space settings and their General tab. Expect the card "AI-DLC source" below Runtime, as on the screenshots of pull request #950. A space that saved a source in the first dev check shows the default again (D97).

4. **Save and reload.** Choose "Public HTTPS URL" as the source, enter an `https://` URL of a repository and a ref, add a plugin by its URL, and save. Saving contacts no repository, so the repositories need not exist. Expect "Saved". After a reload of the page the source and the plugin are still there. In the network tab of the browser, the body of the request `PUT /projects/<id>` holds `nativeMethodology` with `id` and `settings`, and the response of `GET /projects/<id>` holds it too. Neither holds `aidlcSource`.

5. **Another member.** As a member of the space who is not an Owner, open the same tab. The source and the plugin show, and they cannot be changed.

6. **Afterwards.** If the flag was off in step 2, remove it again, and look that the card is gone after about a minute and a quarter:

   ```sh
   aws ssm delete-parameter --name /collaborative-ai-dlc/dev/native-execution
   ```

   Send back whether steps 3 to 5 showed what they should, and the body of the `PUT` request from the network tab. With public repositories it holds no secret. The dev check is then ticked here and in pull request #950. New screenshots are not needed, because the card did not change.

---

## B. Runtime building blocks

PRs 5 to 9 are verified by tests. PRs 6 to 9 become reachable from the product in PR 11. PR 5 changes the image that platform intents run in, so it takes effect with the next deploy.

### PR 5: Bun version in the image

- **Scope:** raise `BUN_VERSION` in `lambda/agentcore/Dockerfile` from 1.4.0 to the version AI-DLC's copy runtime requires (1.4.4 or newer), with new checksums.
- **Settled when this PR started**, on 2026-11-30. The plan owner chose the version (D70), how PR 5 is committed and pushed (D71), and that it stays in the stack (D72).
- **Read from AI-DLC's sources on 2026-11-30:** the release notes that 2.11.5 writes and its install guide say that a copy install needs Bun 1.4.4 or newer. The contributor guide asks the same for building and packaging. The preview of 2.11.6 says the same in both guides. The reason given is CVE-2026-111497 in the Brotli decoder that Bun bundles, fixed in 1.4.4. AI-DLC's own CI runs on 1.4.4. No tool of 2.11.5 compares the Bun version at run time (T34).
- **Not only native.** The flag does not matter for this PR. The image's Bun also runs the code sensors of platform intents and the MCP servers that a space starts with `bun` or `bunx`, and the agent CLIs find it on their `PATH`. The change reaches all of them with the next image. One difference can show there: `bunx` with a flag that Bun does not know ran before and stops with an error now, as tried in both images. Bun's notes say the same of `bun install`. The arguments of an MCP server are the space's own, so a server started that way would no longer start.
- **Rebased** on 2026-11-30 onto `main` at 2370343d, together with PRs 1 to 4. Two commits of PR 4 conflicted with #764. It added the lane sync policy of a space at the two places where PR 4 added the AI-DLC source: the response of a save in `lambda/projects/index.js`, and `UpdateProjectInput` in `frontend/src/services/projects.ts`. Both lines are kept. PR 4's check of the setting still comes before the first write of a save. One test of PR 1 failed after the rebase, and PR 1's branch gained a commit for it; PR 1's section says what changed.
- **Built:** the version, the two checksums, and a comment that names the minimum. The checksums are those of Bun's `SHASUMS256.txt` for 1.4.5. The archives downloaded on 2026-11-30 hash to them. The values for 1.4.0 that the Dockerfile held are in that file of 1.4.0, so the source is the same.
- **Changed in Bun since 1.4.0,** read from Bun's release notes of 1.4.1 to 1.4.5. From 1.4.4 on, `bun install` and `bunx` refuse a flag they do not know, where they ignored it before; flags of npm, Yarn, pnpm and npx are still translated or skipped. The sensor fixtures in the repository put their flags after the name of the tool, and the scripts of AI-DLC 2.11.5 give `bunx` only `--package` and `--bun`. 1.4.5 is a security release. It updates five bundled libraries, fixes TLS, DNS and HTTP/3, among them a use-after-free in HTTP/3 that Bun rates high, and checks custom root certificates more strictly. The sensors' Bun is given no such certificate (`SENSOR_ENV_ALLOWLIST` in `sensor-runner.js`). The image grows from 2.08 GB to 2.11 GB on amd64.
- **Tests:** no test of the image changed; the commit on PR 1's branch added one for the lane sync policy. `lambda/agentcore/test/sensor-runner-script.test.js` runs sensor scripts through `bunx` with a real Bun. It is skipped where Bun is not on `PATH`, and that is the case in CI (T33). PR 5 ran it with Bun 1.4.0 and with Bun 1.4.5 on `PATH`. Its fixtures are older than the scripts in use today, so PR 5 also ran them, and the `bunx` forms of AI-DLC 2.11.5, in the image with 1.4.0 and in the image with 1.4.5, and compared output and exit codes.
- **Seen on both versions, not changed here:** in a checkout without `node_modules`, the linter script of the fixtures reports ESLint as unavailable although the checkout has an ESLint configuration. Bun fetches ESLint into its own cache when the script looks for the project's copy, the script takes that for the project's, and Node cannot run it from there. AI-DLC 2.11.5 leaves a copy in Bun's cache out.
- **Where it was built.** The machine that built the amd64 image has no outbound port 80, and the first step of the Dockerfile reads Debian's package lists over HTTP. A local proxy fetched the same addresses over HTTPS for these builds. The Dockerfile was not changed for it. The machine has no emulation for arm64, and nothing in CI builds amd64 (T35). Nothing in CI or in the image scan would have reported the old Bun either (T36).

Acceptance criteria:

- [x] The image builds for amd64 with checksum verification, and `bun --version` matches. Split from the next criterion by PR 5. Built on 2026-11-30 from the changed Dockerfile. In the image, `bun --version` and `bunx --version` answer 1.4.5 as the user `node`. A build with the checksum of another version stops at the checksum step.
- [x] The image builds for arm64 with checksum verification, and `bun --version` matches. The `scan (agentcore)` job of the Container Images workflow built the image on an arm64 runner (`ubuntu-24.04-arm`) for pull request #953 on 2026-11-30. Its log shows the Bun step with the arm64 checksum, the passed checksum check, and the step finished; the step ends with the comparison of `bun --version`.
- [x] The existing code sensors that use `bunx` still pass their tests. With Bun 1.4.5 on `PATH`, the 5 tests of `sensor-runner-script.test.js` pass, as they do with 1.4.0; without Bun they are skipped (T33). The three type-check tests need a working `bunx`. The two linter tests accept a missing ESLint, so they prove less. In the image, the type-check and linter fixtures, `bunx tsc`, `bunx --package typescript@6 tsc`, `bunx eslint@10` and `bunx --bun eslint@10` give the same output and exit codes on 1.4.0 and on 1.4.5.
- [x] `terraform/tests/agentcore-image.tftest.hcl` passes.
- [x] Dev check: after a deploy of this branch, a command in a session of the core runtime answers 1.4.5 to `bun --version`. Added by PR 5, and split from the next criterion on 2026-11-30. Done by the plan owner on 2026-11-30 with this branch deployed to dev: in a new session, `bun --version` printed `1.4.5` and ended with exit code 0 and status `COMPLETED`. The deploy gives the runtime a new image, for platform intents as well.
- [x] Dev check: in a session of the core runtime, `bunx --package typescript@6 tsc --version` and `bunx --bun eslint@10 --version` fetch and run their tools. Added by PR 5. Done by the plan owner on 2026-11-30 with this branch deployed to dev, in one new session. Both commands resolved and downloaded their packages and ended with exit code 0 and status `COMPLETED`. The first printed `Version 6.0.3`, the second `v10.16.0`.

Verify: build the image for both architectures. `npx vitest run --project=agentcore` with the image's Bun version on `PATH`; without Bun the suite named above is skipped. `terraform -chdir=terraform test -filter=tests/agentcore-image.tftest.hcl`. In dev, run the commands of the dev check with `InvokeAgentRuntimeCommand`, as the dev check of PR 3 did; the testing steps give them.

Testing steps for the dev checks, which are the checks left to the plan owner (D73). Run them from the repository root, in a shell with AWS credentials for dev. The session that built PR 5 has no access to dev, so the plan owner runs them. `in_session` is the function the dev check of PR 3 ran on 2026-11-29, with a timeout of 300 seconds in place of 60. On 2026-11-30 the plan owner ran them in dev, which already had this branch deployed: the call of step 2, which answered 1.4.5, and the two `bunx` commands of step 4. Both dev checks are ticked. The first command of step 4 and step 5 were not run. The steps stay here for a later deploy.

1. **Plan.** Check out the branch and plan the deploy. `./scripts/deploy-frontend.sh dev` is not needed: PR 5 changes nothing in the frontend.

   ```sh
   git fetch origin
   git switch feat/native-bun-version
   git pull --ff-only
   ./scripts/deploy-terraform.sh dev --phase plan
   ```

   Expect the image of the core runtime with a new tag, and the runtime changed in place to that image. Lambdas change as well where `main` has moved since the last deploy of dev. No storage resource is added or removed (D57). If the plan removes the file system, do not apply it: the storage variable is then not set for this plan, and the removal deletes every workspace (D55).

2. **Before the apply.** Define the function that step 4 uses, and ask the running image for its Bun. The last line can be left out; it shows that the check tells the two images apart.

   ```sh
   RUNTIME_ARN="$(terraform -chdir=terraform output -raw agentcore_runtime_arn)"

   in_session() {
     RUNTIME_ARN="$RUNTIME_ARN" SESSION_ID="$1" SHELL_COMMAND="$2" node --input-type=module -e '
       import { BedrockAgentCoreClient, InvokeAgentRuntimeCommandCommand } from "@aws-sdk/client-bedrock-agentcore";
       const client = new BedrockAgentCoreClient({ region: process.env.RUNTIME_ARN.split(":")[3] });
       const response = await client.send(new InvokeAgentRuntimeCommandCommand({
         agentRuntimeArn: process.env.RUNTIME_ARN,
         runtimeSessionId: process.env.SESSION_ID,
         contentType: "application/json",
         accept: "application/vnd.amazon.eventstream",
         body: { command: process.env.SHELL_COMMAND, timeout: 300 },
       }));
       for await (const event of response.stream) console.log(JSON.stringify(event));
     '
   }

   in_session "bun-check-$(uuidgen)" '/bin/sh -c "bun --version"'
   ```

   The first argument of `in_session` is a session id and the second a command. A call prints one line per event. Expect `{"chunk":{"contentStart":{}}}`, `{"chunk":{"contentDelta":{"stdout":"1.4.0\n"}}}` and then `{"chunk":{"contentStop":{"exitCode":0,"status":"COMPLETED"}}}`. The answer is 1.4.5 if dev already runs this branch, as it did on 2026-11-30. The first call of a new session took about 10 seconds on 2026-11-29.

3. **Apply,** after the review of the plan. The apply builds the image and pushes it.

   ```sh
   ./scripts/deploy-terraform.sh dev --phase apply
   ```

4. **The check,** in a new session. A session that started before the apply can keep the old image.

   ```sh
   SESSION="bun-check-$(uuidgen)"
   in_session "$SESSION" '/bin/sh -c "id; command -v bun; command -v bunx"'
   in_session "$SESSION" '/bin/sh -c "bun --version"'
   in_session "$SESSION" '/bin/sh -c "bunx --package typescript@6 tsc --version"'
   in_session "$SESSION" '/bin/sh -c "bunx --bun eslint@10 --version"'
   ```

   Every call ends with `"exitCode":0,"status":"COMPLETED"`. Expect, in this order:
   - `uid=1000(node)`, and one path each for `bun` and `bunx`.
   - `1.4.5`.
   - `Version 6.` and the rest of the version. It was `Version 6.0.3` on 2026-11-30, in the amd64 image and in dev. Before it, `bunx` reports on `stderr` that it resolved and downloaded the package, when the package is not in its cache.
   - `v10.` and the rest of the version. It was `v10.16.0` on 2026-11-30, in the amd64 image and in dev.

   What a failure means:
   - **`1.4.0`:** the session runs the old image. Look whether the apply finished, and take a new session id.
   - **An exit code other than 0 from `bunx`, with an error about the download:** the session does not reach the npm registry. The code sensors of platform intents fetch their tools the same way, so that is a finding about dev, not about Bun.
   - **`"status":"TIMED_OUT"`:** the command took more than 300 seconds.
   - **`AccessDeniedException`:** the credentials of the shell lack `bedrock-agentcore:InvokeAgentRuntimeCommand`.

5. **A platform intent, if wanted.** It is not a criterion of PR 5. The new image runs platform intents as well. Where the workflow of an intent has the code sensors `linter` and `type-check`, a run in the UI shows them on the new Bun. Run to its end, the intent also answers the open criterion of PR 3, "A platform intent still runs end to end in dev after the apply".

6. **Afterwards.** Nothing is put back. The sessions end on their own, and dev keeps the image of this branch until the next deploy. Send back the lines that the calls printed. Those of a passing run hold no secret and no account id; an error from AWS can name the runtime's ARN. The dev checks are then ticked here and in pull request #953, and the pull request can leave draft (D69).

### PR 6: Sandbox scope for a workspace

- **Scope:** in `lambda/agentcore/sandbox/`, a scope built from `projectId` and `intentId`. A process in that scope sees its own workspace and nothing else under the mount. Since D48, the processes of a platform intent see nothing under the mount at all.
- **Check first:** whether sandbox-runtime 0.0.81 can re-allow one directory inside a denied tree. If not, the launcher's own mount namespace does the scoping. Since D48 also: whether the processes of a platform intent can be kept away from the mount while the Admin sandbox is off. If they cannot, stop and re-plan where the storage is mounted.
- **Note from PR 3:** the mount is on the core runtime, and AgentCore gives it to every session. A platform intent's CLI, sensors and MCP servers run as the same user as native ones. The Admin sandbox is off by default, and its starter configuration allows reads and writes everywhere except four credential paths. Without this PR, a platform intent in one space could read and change the native workspaces of every space.
- **Note from the review of PR 3:** hiding the mount's path is not enough. A process that can read the runtime role's credentials and open a connection to a mount target can speak NFS to the file system itself (T27). The scope has to close that route as well.

Acceptance criteria, all proven in the real image:

- [ ] A process in intent A's scope can create and read files in A's workspace.
- [ ] It cannot list, read or write another intent's workspace in the same space.
- [ ] It cannot list, read or write anything of another space, including that space's AI-DLC cache.
- [ ] A symlink in A that points at B cannot be followed, and `..` traversal fails.
- [ ] Identifiers are validated as safe path segments before any path is built.
- [ ] The scope applies whether the Admin sandbox setting is on or off. Request payloads and child environment variables cannot disable or widen it.
- [ ] No process of a platform intent can list, read or write anything under the mount, whether the Admin sandbox setting is on or off. Added by D48.
- [ ] No process of an intent, native or platform, can reach the file system by another route than its scope, in particular not over NFS with the runtime role's credentials. Added by the review of PR 3 (T27).
- [ ] Apart from that, sandbox behaviour for platform intents is unchanged. On a runtime without the storage it is exactly as today. Existing sandbox tests pass unmodified. Changed by D48; the criterion was "unchanged".

Verify: `npx vitest run --project=agentcore` plus the SRT image integration tests (`./scripts/agent-e2e-testing.sh --sandbox`, see `docs/development/testing.md`).

### PR 7: Prepare: directory and checkout

- **Scope:** runtime command `native-prepare-start` in `lambda/shared/agent-command-registry.js`, accepted and run in the background like `init-ws-start`. The workspace root becomes a per-invocation value (today a constant in `lambda/agentcore/http-server.js`). Checkout reuses `checkoutRepos` and the credential chain.
- **Reference:** `native/efs-workspace.js` on the branch.
- **Note from PR 3:** the mount's path is `NATIVE_WORKSPACE_ROOT` in `lambda/agentcore/native-workspace.js`, and `nativeWorkspaceAvailable` in that file says whether the storage is mounted. It is the check behind `native_storage_unavailable`. It has no timeout: on a mount that stops answering it waits, and it holds one of Node's four file system threads while it does. `capabilities` only runs in fresh sessions, where a broken mount fails the invocation before the container is asked. Prepare runs in a session that lives longer, so it bounds the check.

Acceptance criteria:

- [ ] The command creates the workspace and checks out the intent's repositories on the intent branch, each from its base branch. Several repositories since D21; the primary one is first in `repos`.
- [ ] The intent's attachments are placed in the workspace the way `init-ws` places them (`materializeAttachments`).
- [ ] Credentials reach Git the same way as in `init-ws`. None appear in the payload, in logs or in files on EFS.
- [ ] Running it again on an existing workspace keeps local work. It neither resets nor clones again.
- [ ] Prepare records the commit each repository starts on, once. Running it again keeps that record and the commits made locally since. Delivery counts from it (D89).
- [ ] It fails with a named reason when the storage is missing (`native_storage_unavailable`), the repository is unreachable, or an identifier is invalid.
- [ ] It is refused without a valid grant for that execution, and for an execution that is not native.
- [ ] Platform commands still use `/mnt/workspace`. Existing `init-ws` tests pass unmodified.

### PR 8: Install the methodology into the workspace

- **Scope:** `native-prepare-start` gains the install step, and the adapter module starts here (D83, D91). The host's part works for any methodology (D86): it reads the methodology and its settings from the space, has the adapter resolve them to a version, fetches with a brokered credential, runs the adapter's steps inside the PR 6 scope, caches the result per space and version, and records the methodology and what the adapter reports on the intent. The AI-DLC adapter's part is D6: it names the repository and the commit of the AI-DLC source, the packaging script to run (`bun scripts/package.ts <harness>`), the harness tree to copy into the primary repository and AI-DLC's own project setup to run after it. It reports repository, ref, commit and version.
- **Check first:** whether the packaging script needs network access or a dependency install, and how long clone plus packaging take in the image.
- **To settle with the plan owner when this PR starts:** the functions of the adapter module, and where exactly the line between host and adapter runs in the install. Only what the install of AI-DLC needs is added (D91).
- **Since D58:** prepare also installs the space's AI-DLC plugins. The cache and the record on the intent carry each plugin's commit beside the AI-DLC commit, and the checks named under T18 come first.
- **Note from PR 5:** the image has Bun 1.4.5 at `/opt/bun/bin`, on the `PATH` of the user `node`. AI-DLC names its minimum in its release notes and guides only, and no tool of 2.11.5 checks it (T34). From Bun 1.4.4 on, `bun install` and `bunx` refuse a flag they do not know. Tests that run the packaging script need Bun, and CI has none (T33).
- **Note from PR 4:** the setting is read with `parseStoredNativeMethodology` in `lambda/shared/native-methodology.js`, and `describeNativeMethodology` fills in the default. It gives the id of the methodology and, for `aidlc`, the AI-DLC source (D95). Saving checked the form of the setting only. Whether a repository exists, and whether the space holds a credential for it, shows here.
- **Note from PR 4:** an empty `ref` is stored as it is. What "newest stable release tag" means, and what happens for a repository without release tags, is settled here, for the source and for every plugin. A `ref` was checked for safety only, not for meaning. `HEAD`, `refs/pull/12/head`, a short commit id and a name that is both a tag and a branch all pass. Resolution says what each means, or refuses it.
- **Note from PR 4:** `parseStoredNativeMethodology` tells a stored value that no longer passes the rules (`invalid`) from an unset one. Prepare fails on the first and installs upstream only for the second (D66).
- **Note from PR 4:** the plugin list can hold one repository under two spellings (D67). Comparing the resolved clone URLs or commits would find them.
- **Note from PR 4:** a path segment of a URL may start with `-` or `~`. The clone names its target directory itself and passes the URL after `--`. Whether the clone follows a redirect to another host is decided here.
- **Note from PR 4:** the platform keeps credentials per repository of a space. A private source or plugin that is not one of the space's repositories has none (T29). A public URL and a `gitlab:<host>/<path>` id may name any host (T28).

Acceptance criteria:

- [ ] The default source installs in the real image. The result reports version and commit.
- [ ] A private source reachable through one of the space's connections clones with a brokered credential. Covered per supported provider by a fixture repository.
- [ ] An unreachable source fails with `aidlc_source_unreachable`, naming the repository.
- [ ] A source without a working packaging script fails with `aidlc_source_invalid`, and the timeline shows the script's last lines.
- [ ] The intent records its methodology and the resolved commit. Preparing the same intent again uses both, even when the space setting or the branch head has changed (D85).
- [ ] Packaging and setup run inside the workspace scope. A fixture script that tries to read another workspace or a credential fails.
- [ ] A second intent on the same commit neither clones nor packages again.
- [ ] After install, the primary repository contains AI-DLC's files for Claude Code.
- [ ] Outside the adapter module, prepare names no file, script or command of AI-DLC. A test runs the host's part of the install with a fixture adapter (D83, D86).

### PR 9: Turn with Claude Code

The largest uncertainty in the plan.

- **Scope:** runtime command `native-turn-start`. It reuses the CLI driver, spawn, usage recorder and credential chain, and runs inside the workspace scope. The adapter says where the turn runs, what the CLI is given, and whether the conversation is continued; AI-DLC runs from the primary repository. When the CLI has exited, the adapter reads how the turn ended. The command returns `waiting`, `continue`, `done`, `failed` or `needs-attention` (D87), with what the adapter found: the message or the approval to show, and from PRs 13 to 18 on the questions, the progress, the documents and the checkpoints. Output goes to the existing intent-level output stream.
- **Check first:** how AI-DLC asks its questions when Claude Code runs without a terminal. This decides how reliably `waiting` can be detected.
- **To settle with the plan owner when this PR starts:** the shape of the turn's result, and when the AI-DLC adapter answers `continue` and `needs-attention`.
- **Note from PR 2:** the member's model is `cliModels[cli]` on the draft (D35). A stage run prefers the model of the agent's tier (`tierModels`) in `lambda/agentcore/model-resolver.js`. A native turn has no agent tier, and the snapshotted tier models must not replace the member's pick.
- **Reference:** `native/turn-interaction.js`, `native/transport-instructions.js`, `native/harness-output.js` and `native/method-output.js` on the branch show what version 2.11.1 needed. Read them; do not copy the version-specific parts.

Acceptance criteria:

- [ ] The first turn starts AI-DLC with the intent's title and prompt, and tells it where the attachments are.
- [ ] A turn that ends with AI-DLC asking something returns `waiting` with AI-DLC's message.
- [ ] A later turn delivers the member's reply into the same conversation, also after the runtime session was replaced.
- [ ] If the conversation cannot be continued, a new one starts and AI-DLC resumes from its own saved state. The adapter can also ask for a new conversation itself, and that path has a test as well (D87).
- [ ] `done` is returned only on evidence from the methodology's records: for AI-DLC, when its state says the workflow is complete. An exit of the CLI is no evidence.
- [ ] An end the adapter cannot read returns `needs-attention` with what it found. It is never `done`, and it is not passed off as a question (D14, D87).
- [ ] `continue` is returned when the CLI stopped, AI-DLC asks nothing and its state shows work left (D87).
- [ ] `failed` carries a reason for a CLI error, a credential error and a timeout. Work already done stays in the workspace.
- [ ] CLI and model credentials resolve as for platform intents. A CLI disabled by the Admin is refused.
- [ ] The CLI gets no platform stage prompt and no platform question or artifact tools.
- [ ] The space's custom MCP servers are available to the CLI under the same policy as for platform intents (`lambda/shared/runtime-mcp-policy.js`).
- [ ] Token usage is recorded through the existing usage recorder.
- [ ] A turn never pushes to a remote. A commit the CLI makes locally is kept (D89).
- [ ] Outside the adapter module, the command names no file, state or command of AI-DLC (D83).

Verify: `npx vitest run --project=agentcore` with a scripted model provider, plus the credentialed agent procedure in `docs/development/testing.md` once.

---

## C. First end-to-end run in dev

### PR 10: Intent page for a native intent

Acceptance criteria:

- [ ] A native intent opens in every state (draft, running, waiting, done, failed) with Overview, Work and Graph, and without a permanent loading skeleton.
- [ ] Views that need stages show nothing until PR 15.
- [ ] Work shows the open question with the existing gate card, and the output stream.
- [ ] Platform intents render as before. Existing tests pass unmodified.

### PR 11: Orchestrator loop: start, answer, finish

- **Scope:** one module `lambda/v2-orchestrator/native.js`, entered when the execution is native. Steps: prepare, then turns. The module acts on the result of a turn and knows no methodology (D83). `waiting` opens a human gate with the message the turn reported and a free-text answer; an approval that the methodology requires is such a gate as well. The answer starts the next turn. `continue` starts the next turn without a gate, up to a limit. `needs-attention` stops the loop and leaves the intent to a member. Removes the Start refusal from PR 1.
- **To settle with the plan owner when this PR starts:** how many turns may follow each other without a member, and what an intent with `needs-attention` looks like: failed with Resume, or waiting with a gate.
- **Note from PR 3:** only the runtime reports `nativeWorkspace` so far. The agents Lambda and the verification of managed environments pick fields from the `capabilities` response and drop this one. The Start refusal has to carry it through.

Acceptance criteria:

- [ ] Start on a native draft sets the intent running. The timeline shows the workspace prepared and the methodology installed, for AI-DLC with its version and commit.
- [ ] When AI-DLC waits, the intent is waiting and a gate shows AI-DLC's message.
- [ ] A member answers in free text through the existing answer endpoint. The answer is recorded with the member's identity.
- [ ] One answer starts exactly one turn. A double submit and a replay of the durable execution do not start a second one.
- [ ] `done` ends the intent as succeeded. `failed` ends it as failed with the reason.
- [ ] `continue` starts exactly one next turn, without a gate. When the limit of such turns in a row is reached, the loop stops as for `needs-attention`.
- [ ] `needs-attention` never ends the intent as succeeded. The member sees what the adapter found and can resume or cancel.
- [ ] Cancel during a turn stops the CLI and ends the intent as cancelled. The workspace stays.
- [ ] The page updates without a reload when a turn starts, a question arrives and the intent ends.
- [ ] Start is refused with `native_storage_unavailable` when the space's runtime does not report the storage.
- [ ] Flag switched off: no new start and no new turn. Existing native intents stay readable.
- [ ] A non-member can neither start nor answer.
- [ ] For platform executions, step names and order are unchanged. Existing orchestrator and replay tests pass unmodified.
- [ ] The module names no file, state or message format of AI-DLC. Its tests drive the loop with scripted results of every kind (D83).

Verify: `npx vitest run --project=v2-orchestrator --project=intents`. Dev journey: create, start, answer AI-DLC's questions in free text, reach "complete".

### PR 12: Resume after a failed turn

Acceptance criteria:

- [ ] Resume on a failed native intent starts a new turn in the same workspace, without cloning or installing again.
- [ ] The adapter says what the resumed turn runs. AI-DLC continues from its saved state.
- [ ] A runtime session lost in the middle of a turn fails the turn within the heartbeat timeout, and Resume then works.
- [ ] Resume is refused while a turn is running.
- [ ] Resume also works on an intent that stopped with `needs-attention` (D87).

---

## D. Full experience

### PR 13: Structured questions from question files

- **Scope:** with a `waiting` result, the adapter can report structured questions in the gate's existing shape, and it applies the answers before the next turn. The host carries questions and answers and knows no question format (D83). The AI-DLC adapter reads the active stage's question file at the end of a turn: open `[Answer]:` slots become the questions, and the answer is written into the slots before the next turn.
- **Reference:** `native/question-file.js` on the branch, without its identity gate.

Acceptance criteria:

- [ ] A question file with N questions renders N questions in the existing question editor, with their options in order.
- [ ] Selections and free text are written into the matching `[Answer]:` slots. A test compares the whole saved file with the expected bytes.
- [ ] If the file changed after it was shown, the reply stays in history and the member sees the current questions. Nothing is overwritten silently.
- [ ] A file that cannot be parsed falls back to PR 11's message and free text. The turn does not fail.
- [ ] Drafting an answer together works as for platform intents.
- [ ] No code path checks the AI-DLC version or source.

### PR 14: Stage actions refused for native

Lands before PR 15, because stage rows make these actions reachable.

- **Note from PR 1:** `compose` is refused since PR 1 (D99), with the code of this PR. `compose-report-upload` is not in the list below. It hands out an upload address for a report that only `compose` reads, and it spends no model call. Decide here whether it joins the list (T12).

Acceptance criteria:

- [ ] For a native intent, `rewind`, `revise`, `repair`, `recompose`, `compose`, `quorum-edit`, `decision`, `verify`, `feedback` and `export` return 409 `not_supported_for_native` and change nothing. One test per route. `compose` does so since PR 1 (D99).
- [ ] Their controls do not render for a native intent.
- [ ] Start, answer, cancel, resume and the read routes keep working for native. One test each.
- [ ] Platform intents are unaffected.

### PR 15: Stage sync: plan and stage rows

- **Scope:** at the end of a turn, the adapter reports the progress as a tree of phases and stages, each stage in one of five states (D88). The AI-DLC adapter parses `aidlc-state.md` for it. The orchestrator writes stage rows and the plan from that tree in one step. The intent API returns the plan in the shape the frontend already consumes, and `IntentContext.tsx` uses it for native intents.
- **Reference:** `lambda/shared/native-workspace-projector.js` on main holds the same mapping in the other direction. `native/workflow-resume-state.js` on the branch reads the file.
- **Note from the research for PR 18:** the projector writes the state format of AI-DLC 2.3.3. From 2.11.0 on, the state file still has one row per stage, not per unit. While units are built one after the other, a stage's row is ticked only once every unit has finished that stage.

The first column is the AI-DLC adapter's mapping, and the last one is the host's:

| AI-DLC marker                     | State the adapter reports | Stage row state     |
| --------------------------------- | ------------------------- | ------------------- |
| `[ ]` not started                 | `pending`                 | `PENDING`           |
| `[-]` in progress, `[R]` revising | `running`                 | `RUNNING`           |
| `[?]` awaiting approval           | `waiting`                 | `WAITING_FOR_HUMAN` |
| `[x]` completed                   | `done`                    | `SUCCEEDED`         |
| `[S]` skipped                     | `skipped`                 | `SKIPPED`           |
| the turn fails                    | none; the host sets it    | `FAILED`            |

Acceptance criteria:

- [ ] Every row of the mapping table has a test.
- [ ] The sync step and the frontend work on the reported tree and know no marker of AI-DLC (D83, D88).
- [ ] After a turn, the pipeline bar, the phase diagram and the stage list show AI-DLC's phases and stages with their states. The scope badge shows AI-DLC's scope.
- [ ] The intents list shows the native intent's current phase and stage.
- [ ] A stage awaiting approval links to the open gate.
- [ ] Only the sync step writes stage rows for a native intent.
- [ ] Running the sync twice gives the same rows. Deleting the rows and syncing again restores them.
- [ ] The native loop never reads stage rows to decide what runs next.
- [ ] A state file that cannot be parsed writes no rows and adds a warning to the timeline. The turn does not fail because of it, and the intent shows without a stage breakdown. Whether such a turn can still end as `done` is decided by D87, not here.
- [ ] No background job treats a native `RUNNING` row as orphaned.
- [ ] `docs/concepts/execution.md` records that stage rows of native intents are a projection.
- [ ] Platform intents are unaffected.

### PR 16: Artifacts and graph

- **Scope:** the adapter names its document roots (D98). After each turn it lists the documents the methodology wrote, each with its path below a root and its artifact type (D88). The host checks every path against the roots and the workspace, and ingests the documents through the existing graph writer and `lambda/shared/artifact-extractors.js`. The AI-DLC adapter names the primary repository as its root and lists AI-DLC's documents there.
- **Changed by D98** on 2026-12-02. A criterion below said that the host refuses a path outside the repositories, and PR 19 said that records beside the repositories need a change of the adapter only. Both cannot hold. The bound for a document is now a root that the adapter names, inside the intent's workspace. The bound for delivery stays the repository (PR 17).
- **Check first:** which AI-DLC document paths map to which artifact types. `artifactPath` in `native-workspace-projector.js` has the mapping in the other direction.

Acceptance criteria:

- [ ] Documents AI-DLC wrote appear as artifacts in Work and Graph, with content identical to the file.
- [ ] A changed document becomes a new version of the same artifact, not a duplicate.
- [ ] Items and relationships are derived by the existing extractors. A derivation failure does not fail the turn.
- [ ] Only the documents the adapter lists are ingested, and the AI-DLC adapter lists known document paths only.
- [ ] The host reads a document only below a document root that the adapter named (D98). It refuses a root or a path outside the intent's workspace, a path that leaves a root through a symbolic link, and a path in the conversation store or in the Git metadata of a checkout. So nothing of another intent, of the space's cache or of the platform's own directories is read. One test per refusal. Changed by D98; it was "The host refuses a path outside the repositories".
- [ ] A document in a root beside the repositories is ingested like one in a repository. The AI-DLC adapter names no such root, so the test hands one to the host's check directly. Added by D98.
- [ ] Reading artifacts follows the same authorization as for platform intents.

### PR 17: Delivery at the end

- **Scope:** on `done`, the runtime commits and pushes, and the orchestrator opens the pull request with the step platform intents use. Delivery covers everything since the commit a repository started on: the commits made locally and the work that is not committed yet (D89).
- **Reference:** `commitAndPushAll` in `lambda/agentcore/git-engine.js` already pushes a branch that is ahead of its remote when nothing is left to commit (`isAheadOfRemote`).
- **Note:** this PR delivers once, at the end, for every native intent, whatever its PR strategy says. PR 18 adds the delivery per unit for `pr-per-unit` (D33).

Acceptance criteria:

- [ ] The platform neither commits nor pushes before completion. Commits that the CLI or the methodology made locally stay local until then (D89). PR 18 changes this for `pr-per-unit`.
- [ ] At completion, each repository with changes gets one push and one pull request against its base branch. The link appears on the intent as for platform intents.
- [ ] The engine's commit contains everything that Git does not ignore and that is not committed yet: code, AI-DLC's records and AI-DLC's framework files.
- [ ] Nothing from outside the repositories is committed, in particular not the conversation store. A document root beside the repositories is not committed either (D98, T44).
- [ ] A push or pull-request failure loses no work and leaves the intent succeeded. The intent shows the failed delivery, and the existing delivery retry works.
- [ ] No changes means no empty commit and no pull request. The timeline says so. "No changes" is a clean working tree and no commit since the start (D89).
- [ ] A repository with a clean working tree and new local commits is delivered: its branch is pushed and gets its pull request (D89).
- [ ] A tracker issue linked to the intent is updated at completion, and notifications are sent, as for platform intents.

### PR 18: Delivery per unit

Added by D33. For a native intent with the PR strategy `pr-per-unit`.

- **Scope:** at the end of a turn, the adapter reports the units that are newly finished, each as a checkpoint: the unit, the repository and the commit that holds it (D90). For every checkpoint, the engine pushes that commit and the orchestrator opens the unit's pull request, in durable steps after the turn. What is left is delivered at the end by PR 17. With `intent-pr` nothing changes. The AI-DLC adapter reads the finished units from AI-DLC's records.
- **Check first:** which of AI-DLC's records shows that a unit is finished, at which turn end it appears, and what else is in the working tree by then.
- **Reference:** `commitAndPushAll` and `pushBranch` in `lambda/agentcore/git-engine.js` take a directory and a branch, and need no unit or stage rows. The source-control operations `create-pr`, `set-pr-draft` and `pr-status` take a repository and a branch. The platform's unit pull requests (`ensureDraftPullRequests` and `integrateUnitPullRequests` in `lambda/v2-orchestrator/section.js`) are bound to lanes and their rows and cannot be called from the native loop.
- **Note from PR 5:** a native draft carries the space's lane sync policy (`laneSyncPolicy`) since the rebase onto #764. On the platform it says when a unit lane takes the changes of the intent branch. Native has no lanes. If the units of this PR get branches of their own, it decides whether the value applies.

Known so far, read from the AI-DLC 2.11.5 sources on 2026-11-27 and not yet tried in the image:

- **Where units are listed.** A `yaml` block in `unit-of-work-dependency.md` names every unit and what it depends on. A scope without units generation has no units.
- **From 2.11.0 on.** A new workflow builds one unit after the other in the one working tree and asks for approval at the end of each unit. The approval is an audit record: `GATE_APPROVED` with `Gate Scope: unit-end` and the unit's name. A later `GATE_REJECTED` for that unit takes it back. `aidlc-state.md` does not show it.
- **Before 2.11.0.** A stage runs for every unit before the next stage starts, and no unit is approved on its own. Such an intent gives no signal per unit.
- **The approval probably arrives one turn late.** This is concluded from the protocol, not observed. AI-DLC writes the approval when the next turn starts, and that turn goes on into the next unit. The turn end that shows unit 1 approved then already holds the start of unit 2.
- **Delivered units can change.** A later unit, or a loop back from Build and Test, can change files of a unit that was delivered before.
- **No Git by AI-DLC.** On this path AI-DLC neither commits nor pushes nor opens pull requests.

How the platform does it today, for comparison:

- **One branch and one checkout per unit.** The branch starts from the intent branch. The engine commits and pushes at the end of every stage.
- **The unit's pull request targets the intent branch.** It stays a draft until it is the unit's turn to integrate. A person merges it, and units that depend on it wait for that merge.
- **The intent's own pull request** against the base branch follows at the end, for both strategies.

Native has one working tree and builds units in a row, so the units stack on each other instead of starting from a merged intent branch.

To settle with the plan owner when this PR starts:

- **Branch and base of a unit's pull request.** Either a stack, where each unit's branch targets the branch of the unit before it. Or the platform's shape, where every unit targets the intent branch and the next unit waits for the merge.
- **Waiting for the merge.** Whether the loop goes on to the next unit while a unit's pull request is open.
- **When a checkpoint's commit is taken.** D90 settles that a unit is delivered as a commit, not as the working tree at some turn end, which would include the start of the next unit. The moment is open. The candidate for AI-DLC is a local commit by the engine when AI-DLC asks for the unit's approval, pushed once the approval is recorded.
- **Several units finished in one turn.** This happens when AI-DLC approves units itself. Their changes are then in one working tree and cannot be told apart, so one pull request would cover all of them.
- **A delivered unit that changes later.** Where those changes go. A pushed unit branch is not rewritten.
- **Draft or ready.** If the native pull requests need no draft state, D32's refusal can be dropped for native.
- **Where the unit pull requests show.** A native intent has no lanes (T5).

Acceptance criteria:

- [ ] With `intent-pr`, delivery is exactly as in PR 17. Nothing is committed or pushed before completion.
- [ ] With `pr-per-unit`, a turn end that reports a newly finished unit leads to one push for each repository with changes, of the commit the unit's checkpoint names, and to a pull request that names the unit (D90).
- [ ] A turn end that shows no newly finished unit pushes nothing.
- [ ] A unit is delivered once. A double answer, a replay of the durable execution and a resumed turn create no second commit, push or pull request.
- [ ] The CLI never pushes. The push runs after the turn, with the engine's credentials.
- [ ] The commit contains everything Git does not ignore, and nothing from outside the repositories, as in PR 17.
- [ ] What a unit delivers is fixed by its checkpoint. Work that later turns leave in the working tree is not part of it (D90).
- [ ] At completion, everything not yet delivered is delivered as in PR 17. Nothing is delivered twice and nothing is left out.
- [ ] An intent without units, or without a signal per unit in its records, is delivered once at the end. No AI-DLC version is checked (D14).
- [ ] A failed push or pull request for a unit fails neither the turn nor the intent and loses no work. The intent shows the failure, and the next delivery makes up for it.
- [ ] Cancel, a failed turn and Resume keep the units already delivered. The next delivery continues after them.
- [ ] The unit pull requests appear on the intent with their links.
- [ ] A new runtime command is refused without a valid grant for that execution, and for an execution that is not native.
- [ ] The orchestrator and the engine work on checkpoints and name no record of AI-DLC (D83).
- [ ] For platform intents, step names and order are unchanged, and `pr-per-unit` works as before. Existing tests pass unmodified.

Verify: `npx vitest run --project=agentcore --project=v2-orchestrator --project=intents`. Dev journey: an intent with at least two units in a space set to `pr-per-unit`. One pull request appears after each approved unit, and the rest at completion.

### PR 19: Several repositories with a primary

- **Check first:** how AI-DLC expects additional repositories to be laid out relative to the primary one (`/aidlc intent add-repo`, `set-repos`).
- **Changed by D21:** a native draft holds every repository of the space since PR 1, so the PRs before this one already check out and deliver several repositories. What is left here is making AI-DLC itself aware of the repositories beside the primary one. The picker for the primary repository moved to PR 2. Since D83 that is a step of the AI-DLC adapter, which also says where a turn runs. If the check shows that AI-DLC wants its records beside the repositories and not inside one of them (T14), the adapter's answers change: it names another directory for a turn to run in and another document root (D98). The host's code for turns and for documents does not change. Delivery does not change either, so such records are shown as artifacts and are not committed. Whether that is enough is T44, and this PR decides it.

Acceptance criteria:

- [x] Creating a native intent with several repositories requires `primaryRepo`, one of them. Otherwise 400. Met by PR 1.
- [ ] Prepare installs AI-DLC in the primary repository and registers the others with AI-DLC's own command. The registration is a step of the adapter, and the host runs it (D86). The checkout of all repositories is PR 7.
- [ ] Delivery pushes and opens a pull request for every repository with changes.
- [x] The primary repository cannot change after Start. Met by PR 1: it is set at creation and no route changes it. Changing it on a draft is T13.
- [ ] Single-repository native intents behave as before.

### PR 20: Update the methodology on a running intent

- **Scope:** an action on a native intent that installs the current version of its methodology. The host resolves the space's setting again, runs the adapter's update steps inside the workspace scope and records the new version (D86). The AI-DLC adapter packages the new commit and copies it over the project with AI-DLC's own refresh. The methodology of an intent does not change (D85).
- **Since D58:** the update also resolves the plugin sources again and composes them over the new AI-DLC. AI-DLC's guide asks for a plugin sync after every engine refresh.

Acceptance criteria:

- [ ] A member can trigger the update while the intent waits for a reply. It is refused during a turn.
- [ ] The update resolves the space's source at that moment. The same commit reports "already up to date" and changes nothing.
- [ ] A different commit is packaged, copied over the project with AI-DLC's own refresh, and recorded on the intent. The timeline shows old commit, new commit and the member.
- [ ] Without this action, an intent never changes its commit: not when the space setting changes, and not when the source gets a new release.
- [ ] A failed update is shown with a retry. No turn runs on a half-updated workspace.
- [ ] The next turn works, and the stage sync shows the new version's plan.
- [ ] A non-member cannot trigger it. With the flag off it is refused.

---

## E. Release

### PR 21: Managed environments

- **Check first:** whether the Instances backend accepts an EFS access point.
- **Note from PR 3:** AWS's documentation answers the check with no. A runtime on the Instances compute type takes neither session storage nor an EFS access point; AgentCore refuses the request. A runtime also takes at most two EFS access points. The runtimes of managed environments already use the core runtime's role and security group, so they hold the permission to mount and can reach the mount targets (D52, T27).

Acceptance criteria:

- [ ] Storage deployed and the environment's runtime in VPC mode: new environment revisions get the mount, and a native intent runs in a space that uses the environment.
- [ ] Storage absent, or network mode `PUBLIC`: the runtime is created with exactly today's parameters. Start is refused with `native_storage_unavailable`, and the draft page says why.
- [ ] Existing environment revisions are not modified.
- [ ] `terraform/tests/managed-environments.tftest.hcl` covers the added permissions.

### PR 22: Cleanup on deletion

Acceptance criteria:

- [ ] A native intent keeps its workspace after it ends, until the intent is deleted.
- [ ] Deleting a native intent stops a running turn and removes its workspace.
- [ ] Deleting a space removes the space's directory, including the AI-DLC cache.
- [ ] If the workspace cannot be removed, the deletion reports the failure and can be repeated. No workspace is left behind without its intent.
- [ ] Removal validates its path and cannot delete outside the mount.

### PR 23: Admin switch and documentation

Acceptance criteria:

- [ ] An Admin card switches the flag through `PUT /agents/settings`, like `StageSkippingCard.tsx`. Only platform admins can use it.
- [ ] A parity review walks through every feature and every space and Admin setting of platform intents, and records whether each applies to native. Every gap is in "Open topics".
- [ ] A review of the code confirms D83: outside the AI-DLC adapter and the rules of its settings, no native code names a file, state or command of AI-DLC. What it finds is fixed or listed in "Open topics".
- [ ] `docs/using-the-platform/` describes creating, answering, updating AI-DLC and delivery for native intents, and the AI-DLC source and the plugins of a space. Changed by PR 4; the criterion did not name the space setting.
- [ ] A short `docs/concepts/native-execution.md` describes this design: the host, the adapter and what an adapter provides (D83). The installation docs describe `enable_native_workspace_storage`. In `docs/getting-started/prerequisites.md`, the list of AWS services gains Amazon EFS, and the section on `kms_key_arn` says that the key also encrypts the workspace file system (D50). A permissions boundary has to allow the role's four EFS actions. `docs/concepts/architecture.md` names the role's EFS permission since PR 3 and gets the full picture here.
- [ ] The full journey passes in dev with a real model: create, start, structured answers, stage progress, artifacts, update, completion, pull request.
- [ ] Switching the flag off afterwards hides native and leaves existing native intents readable.

---

## Checks to do first

Each is the first task of its PR. A negative result changes that PR and is recorded here. The checks of PRs 8, 9, 15, 18 and 19 are about AI-DLC; what they find goes into the AI-DLC adapter (D83).

| PR  | Question                                                                                                                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3   | Does AgentCore accept session storage and an EFS access point on one runtime? Yes: AWS documents it (D47), and dev has run with both since the apply of 2026-11-29.                                                                                       |
| 6   | Can the sandbox runtime re-allow one directory inside a denied tree? Can the processes of a platform intent be kept away from the mount while the Admin sandbox is off (D48)? Can the route over NFS with the runtime role's credentials be closed (T27)? |
| 8   | Does AI-DLC's packaging script need network access? How long does it take? Since D58: does the compose step for plugins work on this install path (T18)?                                                                                                  |
| 9   | How does AI-DLC ask questions when Claude Code runs without a terminal?                                                                                                                                                                                   |
| 15  | Is the format of `aidlc-state.md` stable across the versions customers will use?                                                                                                                                                                          |
| 18  | Which AI-DLC record shows a finished unit, at which turn end, and what is in the tree by then?                                                                                                                                                            |
| 19  | How does AI-DLC expect several repositories to be laid out?                                                                                                                                                                                               |
| 21  | Does the Instances backend accept an EFS access point? No, by AWS's documentation, read for PR 3.                                                                                                                                                         |

## Sign-offs

The plan owner signs off:

- **Every merge** into `main`.
- **Every Terraform plan** before it is applied. `./scripts/deploy-terraform.sh dev --phase plan` saves the plan for review, and `--phase apply` then applies exactly that plan. PRs 1, 3 and 21 change Terraform; other PRs may add permissions.
- **Switching on** the storage variable and the flag, per environment.
- **The release**, which is PR 23.

## Open topics

Work that is postponed, so it can be followed. Whoever works on a PR, person or agent, adds a row here in that PR whenever something is left out, found missing or put off.

| #   | Topic                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | When                                                                 |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| T1  | Output and token usage per stage; a pipeline bar that moves during a turn                                                                                                                                                                                                                                                                                                                                                                                                                                        | After release                                                        |
| T2  | Codex, OpenCode and Kiro, one PR each                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | After release                                                        |
| T3  | Stage actions for native: rewind, revise, repair, recompose, compose                                                                                                                                                                                                                                                                                                                                                                                                                                             | After release                                                        |
| T4  | Quorum edit, artifact verification, unit feedback and workspace export for native                                                                                                                                                                                                                                                                                                                                                                                                                                | After release                                                        |
| T5  | Units as separate lanes that run in parallel. Native builds units one after the other and shows one row per stage. The pull request per unit moved into the release (D33, PR 18).                                                                                                                                                                                                                                                                                                                                | After release                                                        |
| T6  | Messages to the agent outside a question                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | After release                                                        |
| T7  | Sensor results and stage review views. AI-DLC runs its own checks; the views stay empty.                                                                                                                                                                                                                                                                                                                                                                                                                         | After release                                                        |
| T8  | Exact stage start and end times, from AI-DLC's `runtime-graph.json`                                                                                                                                                                                                                                                                                                                                                                                                                                              | After release                                                        |
| T9  | A check of AI-DLC release signatures. The recorded commit identifies the version instead.                                                                                                                                                                                                                                                                                                                                                                                                                        | Not planned                                                          |
| T10 | Further parity gaps                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Found by the parity review, PR 23                                    |
| T11 | Sparse checkout for native intents. Refused with 400 since PR 1 (D25).                                                                                                                                                                                                                                                                                                                                                                                                                                           | Parity review, PR 23                                                 |
| T12 | `compose` on a native draft ran the composer when called through the API directly. It is refused since 2026-12-02, in PR 1 (D99). Left: `compose-report-upload` still hands out an upload address for a native draft. It spends no model call.                                                                                                                                                                                                                                                                   | Done in PR 1; the upload route in PR 14                              |
| T13 | Changing the primary repository of a native draft. It is set at creation only. A PATCH that carries `primaryRepo` is ignored, not refused.                                                                                                                                                                                                                                                                                                                                                                       | PR 19                                                                |
| T14 | Several repositories reach PRs 7 to 18 before PR 19 has checked AI-DLC's layout (D21). First finding, 2026-11-27: the AI-DLC 2.11.5 guide puts several repositories beside one `aidlc/` directory with the records, not inside one of them. That does not match D10. Since D83 the answer changes the AI-DLC adapter only: it says where a turn runs and where the records are. Since D98 it names the place of the records as a document root, so the host reads them there. They would not be delivered (T44). | Checked in PR 7 and PR 19                                            |
| T15 | The orchestrator's `quorum-edit`, `cleanup-branches` and `retry-delivery` events return before the native check (D27). No native intent can reach them while it stays a draft.                                                                                                                                                                                                                                                                                                                                   | PR 11                                                                |
| T16 | `POST /delivery` and `POST /derive` are not in PR 14's list. On a native draft, `delivery` is refused only because no workflow resolves, and `derive` runs as on a platform draft.                                                                                                                                                                                                                                                                                                                               | PR 14; delivery retry in PR 17                                       |
| T17 | Unit branches and open unit pull requests of a native intent that is cancelled, failed or deleted.                                                                                                                                                                                                                                                                                                                                                                                                               | Parity review, PR 23                                                 |
| T18 | AI-DLC plugins in native workspaces ([#916](https://github.com/aws-samples/sample-collaborative-ai-dlc/issues/916)). In the first release since D58. The space names the plugin sources since PR 4. Prepare composes them and pins them on the intent in PR 8, and the update refreshes them in PR 20. The checks in the notes below are PR 8's.                                                                                                                                                                 | PR 8, PR 20                                                          |
| T19 | A free-text model on the native draft. The picker offers only the models the runtime reports (D43); the space settings fall back to a text field when the runtime reports none.                                                                                                                                                                                                                                                                                                                                  | Parity review, PR 23                                                 |
| T20 | The frontend type `Intent` declares `workflowId` as a string. A native intent has `null`. `RecomposePanel.tsx` (two calls) and `IntentContext.tsx` (one) pass it on as a string.                                                                                                                                                                                                                                                                                                                                 | PR 10                                                                |
| T21 | The models of the other CLIs on the native draft page. PATCH already accepts them (D44); the page shows Claude Code only.                                                                                                                                                                                                                                                                                                                                                                                        | T2                                                                   |
| T22 | The intents list, the sidebar and the dashboard do not mark a native intent.                                                                                                                                                                                                                                                                                                                                                                                                                                     | PR 10                                                                |
| T23 | One shared model picker. The native draft has the fourth copy of the select, after the space settings, the Admin defaults and the tier table. The free-text fallback of T19 would go there.                                                                                                                                                                                                                                                                                                                      | After release                                                        |
| T24 | The core runtime depends on the workspace storage once the variable is on. A mount that fails makes every invocation fail, platform intents included (HTTP 424, after up to 30 seconds). No alarm watches the file system or its mount targets. With the mount, `capabilities` in a new session took about 10 seconds in dev, in one sample. Without the mount it is not measured.                                                                                                                               | Baseline open at PR 3's dev check; alarm at the parity review, PR 23 |
| T25 | The workspace file system has no backup and no lifecycle policy (D50). Work that is not pushed yet lives only there (D9).                                                                                                                                                                                                                                                                                                                                                                                        | Parity review, PR 23                                                 |
| T26 | Nothing protects the workspace file system against removal. Setting the variable to `false`, or destroying the stack, deletes every workspace (D55). Switching it off also interrupts the core runtime (D56); what new sessions do meanwhile is not observed yet, because dev keeps its storage (D57). A way to take the mount off the runtime first, and to remove the storage in a second step, would solve both.                                                                                              | PR 22                                                                |
| T27 | A process that holds the runtime role's credentials and sits in the runtime's security group can reach the workspace file system over NFS without the mount. That is every unsandboxed process in the core runtime, and in the runtimes of managed environments, which share both (D52). Read from the configuration and from how EFS authorises a client; not tried. If PR 6 cannot close the route, the storage needs a role and a security group of its own.                                                  | PR 6; managed environments in PR 21                                  |
| T28 | A public URL as source or plugin may name any host (D65), and so may a `gitlab:<host>/<path>` id, whose host is checked for its form only. Prepare clones from inside the runtime, so a Space Owner can make it connect to a host inside the deployment's network. Remote MCP servers have the same rule today. PR 8 must send a credential only to an instance the space is connected to. Nothing is cloned before PR 8.                                                                                        | PR 6 for what a workspace process may reach; PR 8                    |
| T29 | A private AI-DLC source or plugin that is not one of the space's repositories has no credential. The platform keeps credentials per repository of a space, not per provider (D5). PR 8 decides whose credential clones such a repository.                                                                                                                                                                                                                                                                        | PR 8                                                                 |
| T30 | The repository picker of the AI-DLC source card lists what the member who edits can see. Without an own connection to a provider the space reaches through OAuth, the member gets that provider's error instead of a list. GitLab lists only projects the member has Developer access to, so a repository the member can only read is not offered. A repository id cannot be typed into the card; the API takes one.                                                                                             | Parity review, PR 23                                                 |
| T31 | The plugin list has no control that changes the order. A plugin moves by being removed and added again. Whether the order matters to AI-DLC's compose step is part of PR 8's check.                                                                                                                                                                                                                                                                                                                              | PR 8                                                                 |
| T32 | The rules for the AI-DLC source refuse some forms that are in use (D65): an Azure DevOps project or repository name with a space (`%20`), the clone URL Azure DevOps shows by default (`https://<org>@dev.azure.com/...`, which carries a user name), and a tag that contains `+` or `@`, such as `v1.0.0+build.1`. A commit names such a tag instead.                                                                                                                                                           | Parity review, PR 23                                                 |
| T33 | The suite that runs the real code sensor scripts through `bunx`, `lambda/agentcore/test/sensor-runner-script.test.js`, is skipped where Bun is not on `PATH`. CI has no Bun, so a change of the image's Bun is not tested against the sensors there. PR 5 ran the suite by hand.                                                                                                                                                                                                                                 | PR 8, whose tests need Bun                                           |
| T34 | AI-DLC names a minimum Bun version for a copy install, in its release notes and guides only: 1.3.8 from 2.11.0 and 1.4.4 from 2.11.3, by the changelog of 2.11.5. A space without a setting takes the newest stable release (D4), so a later release can ask for a newer Bun than the image has. Nothing compares the two (D14).                                                                                                                                                                                 | PR 8                                                                 |
| T35 | Nothing in CI builds the amd64 image. Terraform builds it at a deploy with `enable_instances_compute` on. PR 5 built it by hand.                                                                                                                                                                                                                                                                                                                                                                                 | PR 21                                                                |
| T36 | Nothing watches the binaries the image pins by version and checksum, such as Bun and uv, for vulnerabilities. Bun 1.4.4 of 2026-10-22 fixed CVE-2026-111497, and the image kept 1.4.0 until PR 5. The image scan reports OS packages and npm packages; none of its alerts names Bun or that CVE. Not specific to native, so an issue of its own fits better than this list.                                                                                                                                      | Parity review, PR 23, unless an issue takes it over                  |
| T41 | A second methodology. The adapter's contract is drawn from AI-DLC alone (D91), so it is a guess until a second adapter exists. A second methodology needs, beside its adapter, a way to choose it in the space settings, a card for its settings, and a check of the contract against the way it runs without a terminal.                                                                                                                                                                                        | Not planned                                                          |
| T42 | Texts and choices that assume one methodology (D92): the label "Native AI-DLC" on the New Intent page, and the CLIs the native draft page offers. With a second methodology both come from the methodology of the space.                                                                                                                                                                                                                                                                                         | With a second methodology                                            |
| T43 | The mount `/mnt/aidlc`, the access point root `/aidlc`, the cache directory `aidlc-cache` and the conversation store `.aidlc` keep their names (D92). Once PR 7 has put workspaces on the storage, a new name for the mount or the access point root means moving every workspace.                                                                                                                                                                                                                               | Not planned                                                          |
| T44 | Documents in a root beside the repositories are shown as artifacts and are not delivered, because delivery commits and pushes the repositories only (D98, PR 17). For AI-DLC this matters if PR 19 finds that its records belong beside the repositories (T14): D10 says that the records are delivered with the code. Then it has to be decided whether and how they reach a repository.                                                                                                                        | PR 19, with T14                                                      |

Criteria kept for T1:

- [ ] Output and token usage produced during a turn carry the stage that was current at that moment.
- [ ] A stage's detail view shows its own output and usage.
- [ ] The pipeline bar moves during a turn, not only at its end.

Notes kept for T18. The request is [#916](https://github.com/aws-samples/sample-collaborative-ai-dlc/issues/916). What is said about AI-DLC is read from its 2.11.5 sources (`docs/reference/18-plugin-mechanism.md`) on 2026-11-27 and not tried in the image.

- **What a plugin is.** AI-DLC's own way to customise the method without a fork. A plugin is a Git repository that adds stages, agents, scopes, sensors and knowledge, and adds to core stages. It is composed into an installed project, not into the AI-DLC source.
- **What is asked.** A space names plugin sources, each a repository and a ref, under the rules of the AI-DLC source (D5; a URL containing credentials is rejected). Prepare clones them and composes them after the install. The intent records each plugin's commit beside the AI-DLC commit (D7). An update of AI-DLC resolves and composes them again.
- **What it touches.** The space setting (PR 4). The install step, its cache and the record on the intent (PR 8). The update (PR 20). Deciding before PR 4 keeps the setting and the record from changing shape later.
- **How AI-DLC composes.** With the `aidlc` binary, `aidlc engine plugin sync`. In an install without the binary, which is what the packaging script gives (D6), the same step is `bun <harness-dir>/tools/aidlc-plugin.ts sync`. A repository that holds the authored plugin is built first, with `aidlc-plugin-build.ts <plugin root> <harness> <out>`. Sync checks no remote registry.
- **Checked by the issue's author.** On 2.11.4, with the binary and no Bun on `PATH`: a plugin built and composed for Kiro and for Claude Code, and doctor reported no problems. The path through the packaging script is not checked.
- **To check in PR 8, if plugins are taken in.** The compose step on the plan's install path, in the real image and inside the workspace scope. Where a plugin goes for Claude Code: AI-DLC documents Claude Code's own plugin store with a hook at session start, and a folder inside the project for Kiro only. How a failed compose is noticed: sync exits 0 for a plugin it holds back, for example when its base plugin is missing, and reports it in its `--json` output and in doctor.
- **Plugin code runs in the runtime.** A plugin can ship sensor scripts, doctor checks and commands. They need the workspace scope, like the packaging script of the AI-DLC source.
- **Composed files are committed.** What compose writes into the harness directory is part of the primary repository and of its commit (D10).
- **A base plugin is not fetched.** A plugin may build on one other plugin. AI-DLC does not fetch it, so the space has to name it as well.

## Not planned

- Anything from the branch's control plane: its tables, queues, Lambdas and per-intent runtimes.
- Moving intents that were created on the branch.
- A second methodology, a registry of adapters, and a picker for the methodology (T41).
