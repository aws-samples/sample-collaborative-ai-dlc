# Decisions: Conventional Branch names for AI-DLC branches

## Sources

`requirements` (FR, NFR and open questions), `architecture` (invariants I1 to I6, decision points D1 to D6, replay analysis), `component-inventory`, `team-practices`, the code quality assessment of the reverse-engineering stage, the human answers of this stage, and the human changes at the summary checkpoints. The components named here are defined in the `components` artifact.

Revisions:

- At the first review gate, on the human's request "fix the major findings": ADR-004 (model destination, permission, settings), ADR-009 (the two halves of cleanup and their Lambdas), and the consequences of ADR-001 and ADR-011.
- At the second summary checkpoint, on six changes the human requested and then confirmed with "Looks correct": ADR-004 (one copy of the alias resolution, the source of the regions, the override that cannot be derived, the built-in target per geo, the corrected destination wording), ADR-009 and ADR-006 (two tests for `branchNaming`), ADR-011 (wording of limit 2, duration of the deploy window, the upgrade note).
- At the second review gate, on the human's request to apply the Minor findings as wording, with no change of the design, confirmed with "Looks correct":
  - ADR-003: the attachment check is bound to the intent, whose id the attachment keys are built from.
  - ADR-004: what `lambda/shared/bedrock-models.js` is today, which settings reach which component today, the agents Lambda, and the gateway case of the corrected `haiku` id.
  - ADR-009: both cleanup paths read `branchNaming` from the record of the cleanup claim.
  - ADR-006 and ADR-002: the condition of the write of the step, and when the step fails.
  - ADR-011: the count of Lambdas the deploy changes.
- At the third review gate, on the human's request "Please do not overdesign. Are 14 components really needed? Do we reuse/extend existing ones and only create new ones when needed? Also fix the major finding.", confirmed with "Looks correct":
  - ADR-002 is rewritten: the step runs behind the run claim in both engines, inside the existing failure path. Its decision, its consequences and one rejected alternative change.
  - ADR-006: the wording about a cancelled execution follows the new placement. The decision is unchanged.
  - ADR-009: the sender and the family rule are named as parts of `v2-orchestrator` and `source-control`, because the component list went from 14 to 8. The decision is unchanged.
  - The Minor findings 2 to 5 of that review are not applied; the human asked for the Major finding only.

Read on 2026-12-21: the AWS documentation on inference profiles, the AWS model card of Claude Haiku 4.5, and the GitHub documentation on deleting a branch. No answer in this stage came from team knowledge.

## How the open questions of `requirements` are answered

| Question | Answer | Decision |
| -------- | ------ | -------- |
| OQ1 Who makes the model call, and is there a route? | A separate Lambda, called from the orchestrator step. No route. | ADR-002, ADR-003 |
| OQ2 Which model, how is it set, what without access? | The existing `haiku` alias, existing settings, fallback without access or without a derivable permission. | ADR-004 |
| OQ3 What is passed for PDF, office files, images; the cut rule? | PDFs as documents, images as images, office files by name; one fixed rule. | ADR-005 |
| OQ4 How are the 29 seconds split? | No split is needed: the start request does no slow work. Classification 20 s, lookup 5 s, inside the run. | ADR-002, ADR-005 |
| OQ5 Reserved sequence and equal unit slugs? | Merge the two words; stable hash for colliding slugs. | ADR-007, ADR-008 |
| OQ6 Where is the rule recorded, which steps are added? | `branchNaming` on the execution; one new step behind a marker, after the run claim. | ADR-002, ADR-006 |
| OQ7 Order-independent code or sequenced pull requests? | Neither: one PR, no roll-out code, by human decision. | ADR-011 |
| OQ8 Do providers accept 200 characters? | Not verified. Names stay at about 160 at most. | ADR-008 |
| OQ10 Does the web application show a start in progress? | The start request is as fast as today. The existing workspace event is emitted before the step; no new indicator and no new event. | ADR-002 |

OQ9 belongs to code generation.

## ADR-001: One shared module owns every branch-name rule

**Context.** The rule for intent branches lives in the intents service, the rule for unit branches in the orchestrator, and the family rule in the cleanup, each as its own string (`architecture` D1, hotspots; code quality assessment). `requirements` FR8.6 asks for one copy. NFR8 forbids shared code that imports a workspace. `lambda/shared` has no branch or slug helper today that could be extended.

**Decision.** `lambda/shared/branch-naming.js` holds the slug rule, the four types, the answer validation, the fallback map, the intent branch builder, the unit branch builder for both rules, the unit pattern and listing prefix for both rules, the name checks and the naming-rule constant. It is pure: no I/O, no clock, no imports from a workspace. The intents service, the orchestrator, the classifier and the family rule of cleanup import it. Their own copies are deleted.

**Consequences.**

- Each string form (FR1.1, FR5.1, FR7.2) is built in one place.
- The naming tests import this module only and need no container.
- A later change of the format is one edit.
- The module is packaged into four Lambdas: intents, orchestrator, classifier and source-control. The source-control Lambda is one of them because the family rule of cleanup runs there (ADR-009). A change of the module redeploys all four.
- The web application cannot import it (separate dependency tree); its timeline pattern stays its own text.
- Security: only this module puts text into a branch name, so the check "only a validated type, a slug and a hexadecimal id" is made in one place (NFR2).

**Alternatives Rejected.**

- *Keep three copies and change each.* Smallest diff, but it keeps the defect the assessment named and breaks FR8.6.
- *A module per concern (slug, intent, unit, family).* More files for functions that always change together; rejected as over-design.
- *Put the rule in the source control service and ask it for names.* A network call for a pure function, and the orchestrator would need it outside a durable step.

## ADR-002: The name is chosen in a durable orchestrator step behind the run claim, not in the start request

**Context.** `requirements` FR2.1, FR3.1 and FR3.6 placed the classification, the recording and the return of the name in the start request. That put up to 25 seconds of work under the 29-second limit of the API gateway. At the first summary checkpoint the human decided: the classification does not need to run before the 202; it moves to a durable step of the orchestrator, before any Git operation; the classifier Lambda is called from there; the dedicated route is dropped; start no longer returns the name. `architecture` requires that runs in progress replay with the names and the order of the operations they have already passed (NFR6).

The previous revision of this decision placed the step directly after `load-meta`, ahead of the split between the platform engine and the native loop. The third review found three defects of that placement, read in the code:

- In `lambda/v2-orchestrator/index.js` the native split comes before the `try` block, before `fail()` and before `mint-run-id`. A step at that place is outside the path that writes `FAILED`, emits the failure event and runs cleanup. An intent whose step used up its retries would stay `CREATED` with no branch, no reason and no event.
- The first timeline event (`v2.workspace.initializing`) would come only after the classification and the lookup, up to about 25 seconds after the 202.
- During the step the record would be `CREATED` with no run claim. A second start or a native resume in that time would launch a second run.

Facts read in the code for the new placement:

- Platform engine: inside the `try`, `mint-run-id` claims the run; the event `v2.workspace.initializing` ("Initializing workspace…") follows; workspace initialization, the first Git operation, comes after it. A throw inside the `try` reaches `catch`, which calls `fail('orchestrator_error', …)`: status `FAILED`, failure reason, event `v2.execution.failed`, then the cleanup of unused branches.
- Native loop (`native.js`): `native-claim` claims the run and sets `orchestratorStartedAt`; `prepare` emits the same workspace event ("Preparing the workspace…") and then starts the prepare job. A throw reaches the `catch` of the loop and its `fail`, with the same status, reason and event. The own operations of this module are named with the prefix `native-`.
- Start sets the status to `CREATED` before it hands the intent to the orchestrator. `CREATED` is startable and cancellable. A native start is refused with 409 `native_restart_unavailable` once `orchestratorStartedAt` is set.

**Decision.**

- The orchestrator gets one new durable step, as one function that both engines call behind their run claim:
  - **Platform engine:** inside the existing `try`, after `mint-run-id` and after the existing event `v2.workspace.initializing`, before workspace initialization. Step name `resolve-branch`.
  - **Native loop:** in `prepare`, after `native-claim` and after the existing workspace event, before the prepare job. Step name `native-resolve-branch`.
- In both engines the step therefore runs before any Git operation.
- `load-meta` stays the first step, because its checkpoint carries the replay markers. Its result gains the marker `branchResolutionVersion: 1`.
- The step is entered only when the checkpointed `load-meta` result has the marker, has no branch, and has status `CREATED`.
- The step result is merged into the meta of the run. The native runtime reads the branch from the execution record, which the step has written before the prepare job starts.
- No new event type is added. The existing workspace event precedes the step.
- The start request is unchanged: status 202, no classification, no lookup, no branch write. A started intent can show `branch: null` until the step has run.
- This decision supersedes FR2.1, FR3.1 and FR3.6. Following from it: in FR2.5, FR3.4, FR3.7 and FR4.2 "the start request" reads "the step"; FR6.2 reads "until the step of its first run"; FR9.2 describes the step instead of a slower start; the 29-second limit of FR2.11, NFR1 and NFR5 holds without a time budget.

**Consequences.**

- Replay of runs in progress: a run that began before the upgrade has a `load-meta` checkpoint without the marker, never enters the step, and keeps the names and the order of its durable operations. For a run that enters it, the step is one new operation between two existing ones. No existing step is renamed, removed or reordered.
- A new run of an old intent has the marker but has a branch: the step is skipped.
- A new run of a new intent that already has its name skips the step: no second classification (FR3.2).
- Inside a new run the step result is checkpointed: a replay does not classify again.
- The start request cannot be slowed or failed by the model.
- Between the 202 and the end of the step, a started intent has no branch. Readers must accept `null`. The web application already types the field as text or null.
- **Failure has an end state.** A failure of the classifier or of the repository lookup never fails the step. The step itself can fail on a database error, on a refused listing of executions, or when its write fails and the second read still shows no branch (ADR-006). The durable runtime retries it. When the retries are used up, the throw reaches the existing `catch` of the engine: the intent is `FAILED`, with a failure reason and the event `v2.execution.failed`. The cleanup that follows a platform failure finds no branch and deletes nothing.
- **Recovery** is the normal one: start the intent again. Start sets the status back to `CREATED`, the gate is met, and the step runs again.
- **No silence.** The existing workspace event is emitted before the step, so the first timeline event follows the 202 as fast as today. The classification and the lookup, up to about 25 seconds, are spent under that event.
- **The time without a run claim does not grow.** Between `load-meta` and the claim there are milliseconds, as today. While the step runs, the intent is in the same state as during workspace initialization today:
  - *A second start of a platform intent* is admitted, as today for the whole `CREATED` phase. The second run replaces the run id in its own `mint-run-id`, and the later writes of the first run fail their condition. Both runs may classify. The conditional write of ADR-006 keeps one name, and the run that loses reads the recorded name and uses it.
  - *A native resume or second start* is refused with 409, as today after the claim.
  - *A cancel* is admitted, as today. The intent becomes `CANCELLED`. On the platform engine the cleanup request of the cancel finds no branch on the remote and deletes nothing. The step may still record a name on the cancelled intent; it performs no Git operation.
- Not traced: what the platform run does after a cancel that arrived during workspace initialization, when its next conditional write fails. This decision does not change that path.
- **Tests** (listed in `components`, "Test obligations stated by this design"): the step fails after its retries; cancel while the step runs; second platform start while the step runs; native resume while the step runs.
- Security: no type value comes from a caller; the name is built inside the run from validated parts.

**Alternatives Rejected.**

- *Classify inside the start request (FR2.1 as written).* Superseded by the human. It needed a time budget under the API limit and a longer start.
- *Run the step before the run claim, directly after `load-meta` and ahead of the platform/native split.* The previous revision of this decision. It saved a second call site, but a failure had no end state, the first timeline event came late, and the time without a run claim grew from milliseconds to seconds.
- *Keep the step before the claim and add a failure path, an event and a start guard of its own for it.* Three new mechanisms that copy what the engines already have behind the claim.
- *A new timeline event for the classification.* The existing workspace event already precedes the step.
- *Enter the step whenever the marker is present, and let it return a recorded name.* One more durable operation in every run for no effect.
- *No marker; gate on "no branch" alone.* It relies on every old run having a branch. The marker is the pattern the orchestrator already uses and costs one field.
- *Classify in the agent runtime during workspace set-up.* The first action of the runtime is a Git operation, and the name must exist before it.

## ADR-003: The classifier is a separate Lambda with one internal action and no route

**Context.** OQ1. The human chose a separate Lambda, then dropped its route. No Lambda in the request path calls a model today. NFR3 asks for one model destination and no intent text in logs. Committed attachment keys are built from the intent id (`intent-attachments/committed/<intent id>/…`).

**Decision.** A new Lambda, `branch-type-classifier`, with one internal action. The orchestrator step invokes it Lambda to Lambda and waits for the answer, the way the orchestrator already calls the source control service. It has no API route. It reads no database: the step passes the execution id and the intent id, title, description, scope and the attachment references. It is called for platform intents and for native intents (FR2.2, FR2.9); a native intent has no scope, so its fallback is `feat`.

*Correction against the first confirmed summary.* That summary said a native intent takes `feat` without a classification. That was a wording error of this stage: FR2.2 and FR2.9 of `requirements` say that a native intent is classified and that `feat` is only its fallback, and the human did not ask to change them. This decision follows `requirements`.

**Consequences.**

- The permission to call the model sits in one component that has no other permission than reading attachments.
- No route means no authorization rule to write and test for it. NFR4 has no route to apply to; IAM is the boundary for who may call.
- When the function is not configured or cannot be invoked, the step takes the fallback with the reason `unavailable`.
- Security: the classifier trusts its caller for the attachment references, with one check of its own. It accepts only keys under the committed attachment prefix of the intent in the request, and it refuses and does not read any other key. The two ids are also used for log correlation. A test covers the refused case.
- Its role reads attachments by key and version, so it needs the plain read and the versioned read permission, limited to the committed attachment prefix. With the plain read alone every attachment read would be refused, and the result would be a quiet fallback.

**Alternatives Rejected.**

- *Call the model from the orchestrator Lambda itself.* Gives the orchestrator model permission and attachment reading it does not otherwise need; rejected for the data path of NFR3, and the human chose a separate Lambda.
- *A route that the web application calls before start.* Dropped by the human. The type would pass through the browser, and API starts would bypass it.
- *Let the classifier load the execution.* Needs database permission and an own authorization rule.
- *Use the agent runtime.* Slow to start, wide permissions, and too late (ADR-002).

## ADR-004: Model, destination, permission, settings and credentials

**Context.** OQ2. The human asked for a multimodal model that reads images and PDFs. The installation already has the settings `bedrock_region` and `bedrock_model_aliases`.

Facts read in the code:

- The alias table (`opus`, `sonnet`, `haiku`), its override and the alias resolution exist only in `lambda/agentcore/model-resolver.js`, a workspace that another workspace may not import. That file also has a private copy of the region-prefix function.
- `lambda/shared/bedrock-models.js` is the model discovery of the model pickers (`listClaudeModels`, `listCodexModels`). It exports the region-prefix function, and the picker uses it. It has no import. The agents Lambda and three files of the agent runtime import it.
- The resolution does not yield a model in one region. A bare Anthropic target gets the prefix of the geo of the Bedrock region (`us`, `eu`, `apac`): that is the id of a cross-region inference profile. Any other override target is used as written, for example a `global.` id or the ARN of an inference profile.
- The alias override reaches only the agent runtime today. The Bedrock region reaches the agent runtime and the agents Lambda.
- Terraform defines no permission to call a model today. The permission of the classifier is the first of its kind in the installation.
- Terraform already runs a Node program at plan time through the external data source, for the Lambda packaging. 17 of the 24 Terraform test files mock that data source with fixed keys.
- The page `docs/using-the-platform/bedrock-gateway.md` prints the built-in alias table with the short `haiku` id.

Facts read in the AWS documentation on 2026-12-21:

- To call a system-defined cross-region profile, a role needs the action on the inference profile in the source region, and on the foundation model in each destination region. The model statement can be limited to calls through one profile with the condition `bedrock:InferenceProfileArn`. A `global.` profile also needs the model resource without a region.
- The destination regions depend on the profile and on the source region. AWS says not to rely on the prefix of a profile id to tell where requests can be routed. The list can include opt-in regions that are not enabled in the account. An organisation policy that blocks a destination region makes the call fail.
- Claude Haiku 4.5 can be called on demand only through a geo or global profile. The documented ids are `us.`, `eu.`, `au.`, `jp.`, `in.` and `global.` followed by `anthropic.claude-haiku-4-5-20251001-v1:0`. No `apac.` profile exists. Every documented id ends in `-v1:0`; the table entry of today does not.

**Decision.**

- **Model.** The classifier uses the alias `haiku`. There is no new setting and no switch (FR2.2).
- **Settings.** The classifier Lambda receives the Bedrock region (the existing `bedrock_region`, which falls back to the deployment region) and the alias override (the existing `bedrock_model_aliases`). It resolves the alias with the shared function, so it resolves exactly as the agent runtime does.
- **Extraction.** The alias table, the override reading and the alias resolution move to `lambda/shared/bedrock-models.js` (component `model-aliases`), beside the model discovery and the prefix function that are already there. Discovery and alias resolution share the file on purpose. The agent runtime imports them. The private copy of the prefix function in `model-resolver.js` disappears.
- **One copy of the resolution, also for Terraform.** Terraform does not resolve the alias. The shared module gains one function that returns what a role needs for an alias: the profile id and the underlying model id, or nothing. Terraform calls it at plan time through a Node program (the external data source) with the two settings, and builds the policy from the answer. It reads the answer with a default of empty, so the existing Terraform tests stay unchanged.
- **Tests for that.** A JS test of the function for the built-in target and for each override form. A Terraform test of the policy statements, and of the case without a grant.
- **Permission.** The role of the classifier Lambda is allowed `bedrock:InvokeModel` on three resources:
  - the inference profile in the Bedrock region;
  - the underlying model in any region, written with a region wildcard on the model resource, only for calls through that one profile (`bedrock:InferenceProfileArn`);
  - the same model without a region, with the same condition, which `global.` profiles need.
- **Source of "every region the profile can route to".** The region wildcard with the profile condition. No table per geo.
- **Targets the deploy can derive.** A bare `anthropic.` id, which gets the geo prefix, and a prefixed profile id that contains `anthropic.`, such as `eu.`, `global.`, `au.`, `jp.` or `in.`. The model id is the part from `anthropic.`. The earlier case "a plain model id in the Bedrock region" is dropped: the resolver always prefixes a bare id.
- **Targets the deploy cannot derive** (a profile ARN, a slash form, a non-Anthropic id). The deploy grants no model permission. The plan does not fail. The model call is refused, the classifier answers `denied`, and the type comes from the fallback by scope. The settings documentation and the upgrade notes say so.
- **Built-in target, id form.** The built-in `haiku` entry becomes the documented id `anthropic.claude-haiku-4-5-20251001-v1:0`. This is the only change of this feature that reaches the model choice of the agents. The gateway page that prints the table is corrected with it.
- **Built-in target, `ap-` regions.** The prefix function is not changed. With the built-in target the call fails in a Bedrock region that starts with `ap-`, and the type comes from the fallback. The settings documentation says to set `bedrock_model_aliases.haiku` to a profile that exists for the region (`global.`, `au.`, `jp.`, `in.`). These forms are derivable, so the permission follows.
- **Check in code generation.** Read the model card again for `us`, `eu` and `apac` and for the id form, and record the result per prefix in the settings documentation. The check is against documentation: no real model call is possible in the build environment.
- **Credentials.** The Lambda calls Amazon Bedrock with its own role. It handles no key and no secret, and it does not use a Bedrock gateway.
- **Destination statement (NFR3, FR9.4), confirmed by the human.** Intent content is sent to Amazon Bedrock, to the model behind the `haiku` alias, through the inference profile the alias resolves to. The request is sent to the configured Bedrock region and can be processed in any destination region AWS defines for that profile from that region. That can lie outside the geography of the source region, can include opt-in regions not enabled in the account, and is every commercial region for a `global.` profile. The documentation states it in these words. The earlier wordings "this model in this region" and "any region of that geo" are withdrawn.
- **Refused calls.** A model call that is refused (no permission, no model access, a blocked destination region) gives the fallback type, but the classifier reports it with its own reason, `denied`, and the step logs it as such.
- **Expected answer time** in normal operation, as an estimate that is not measured: 1 to 3 seconds for text only, 3 to 8 seconds with PDFs or images.

**Consequences.**

- One alias table, one prefix function and one resolution, for the agent runtime, the classifier and the deploy. The classifier at run time and the permission at plan time come from the same function with the same two settings.
- The agents Lambda already imports the shared file for its model picker. It is repackaged and redeployed by this change. Its behaviour does not change, and its picker tests stay green.
- The plan needs Node, as it already does for the Lambda packaging.
- The corrected `haiku` id also applies to agents that use the alias. For calls that go directly to Amazon Bedrock: if the short form works today, the documented form works too. The pricing lookup already removes `-v1:0`. The resolver tests that expect the short id change.
- An installation that sends agent inference through a gateway and has set no `haiku` override sends a different model id to its gateway after the upgrade. Whether the gateway serves it depends on that gateway. The upgrade notes tell the operator to check.
- In `ap-` regions the classifier gives only fallback types until the operator sets the alias. The same built-in target is used by the agents today; the settings description already tells operators to set every alias the account does not serve with its default target.
- An installation that sends agent inference through a gateway or with keys still has a classifier that calls Amazon Bedrock directly with its role. The call succeeds only when the account itself has access to the model; otherwise the type comes from the fallback and the log says `denied`. An operator who does not want intent content to reach Amazon Bedrock directly has no setting for that (FR2.2 forbids a switch).
- An installation that redirected `haiku` to a model without image or PDF input gets the fallback for intents with such files; the log shows it.
- A change of the override changes the permission in the same deploy.
- Not verified: whether Amazon Bedrock accepts the short Haiku id; PDF document input for Haiku 4.5 (the model card page lists text and image input; a rejected document gives the reason `rejected` and the fallback); whether every source region that gets the `us` prefix may call the `us.` profile.
- Security: no model credential exists in the browser, in logs, in fixtures or in artifacts (NFR4). The permission names one profile and one model. The region wildcard on the model is bound to that one profile by the condition; it does not allow a direct call of the model in any region.

**Alternatives Rejected.**

- *A permission for one model in one region.* The first version of this decision. It does not match a cross-region profile; the call would be refused and every intent would silently take the fallback.
- *A permission for all models in all regions.* Works for every override, but gives a component that reads untrusted files far more than it needs.
- *Terraform derives the target itself from the built-in target, the override and the prefix.* The previous version of this decision. It is a second copy of the resolution, so "one alias table" was not true.
- *One data file read by JS and by Terraform.* Removes the second table but leaves the prefix rule and the override rule in two languages.
- *Keep the Terraform copy and pin it with a test.* Two copies stay, and the test needs Terraform evaluated from a Node test.
- *A table of destination regions per geo.* AWS states that destinations depend on the profile and the source region and that the prefix does not determine them. A table would be wrong for some source regions and would age.
- *Fail the plan for an override that cannot be derived.* The alias is set for the agents and the operator has no setting for the classifier alone; a failing plan would block the deploy over a value that is valid for its first purpose.
- *Change the prefix function for `ap-` regions.* It also decides the `opus` and `sonnet` targets of the agents, which were not checked. Outside this feature.
- *Leave the short Haiku id in the table.* The model resource of the permission must match the model id exactly, and no documented id has the short form.
- *A new shared file for the alias resolution, beside `bedrock-models.js`.* The existing file already owns the prefix function and is free of the AWS SDK; a second file would split one small topic and keep the agents Lambda untouched only at the cost of two places for model ids.
- *A fixed model in the Bedrock region, without a profile and without the alias.* Haiku 4.5 cannot be called on demand without a profile, and the installation would have two places that name a model.
- *A new setting for the classifier model.* One more thing to configure for every installation; the existing alias already serves.
- *A larger model (`sonnet`).* Slower and dearer for a one-word answer.
- *Reuse the credential resolution of the agent runtime (keys, gateway).* Brings secrets into a new component; rejected for NFR4. The fallback covers these installations.

## ADR-005: Classifier input, cut rule, untrusted content and time limit

**Context.** OQ3, OQ4, FR2.3 to FR2.5, FR2.8, NFR2, NFR3. Attachments are txt, md, csv, html, pdf, docx, xlsx, png, jpg, jpeg, webp and svg, up to 5 MB each, up to 50 files and 25 MB per intent. The human chose: text files as text, plus PDFs and images sent as documents and images.

**Decision.**

- Always in full: title, description, scope, and the file name of every attachment.
- As text: txt, md, csv, html, svg.
- As documents: pdf. As images: png, jpg, jpeg, webp.
- By file name only: docx, xlsx. No extraction library is added.
- One fixed cut rule, as constants in the classifier: attachments are taken in the order they were attached; a text file gives at most 20,000 characters; all text files together at most 100,000 characters; at most 5 PDFs and at most 5 images are sent, each only when it is within the size limit of the model interface; every file beyond a limit is passed by file name only. Code generation checks the numbers against the documented limits of the model interface and may lower them; the rule stays one rule.
- When the rule cut anything, the classifier writes one log entry with the execution id and what was cut (counts, not content). A cut never fails the classification.
- Untrusted content: a fixed instruction says to answer with one of the four words. Title, description and file content are passed as separate data parts, never joined into the instruction. The answer length is capped. The answer is accepted only when, after trimming, it is exactly one of the four types.
- Time: one attempt, 20 seconds counted by the step from the moment it asks, including attachment reading. Inside it, attachment reading has its own limit of 5 seconds; a file not read in time is passed by file name only and counts as a cut. At the limit the step gives up the call and takes the fallback; a late answer is discarded.

**Consequences.**

- "implement spec.md" with `spec.md` attached puts the text of `spec.md` in the input (FR2.3).
- An attachment that says "answer release" yields a rejected answer and the fallback, or one of the four types (NFR2).
- The 15-second limit of the earlier design is gone; it existed only to fit under the API limit.
- Security: no title, description or file text is logged; logs hold the execution id, counts, the way and the type.

**Alternatives Rejected.**

- *Extract text from PDFs and office files in the Lambda.* New libraries that parse untrusted files; the human chose to send PDFs to the model as documents.
- *Send office files as documents too.* The human chose the option without them.
- *Cut by a share per file.* Harder to state and to test than "in attach order, up to fixed limits".
- *Retry once on a rejected answer.* FR2.4 and FR2.5 say one attempt, no repair.

## ADR-006: The naming rule is recorded on the execution, with the name, in one conditional write

**Context.** OQ6, FR3.4, FR3.5, FR3.7, `architecture` D2. The rule must hold for the whole life of an execution, across runs, and must never be guessed from the look of a name. A marker in `load-meta` has the life of one run, which is wrong for this. In the process store, the lease and owner conditions are added only to a write that sets the status or the run id; every execution update requires the record to exist.

**Decision.**

- The step records `branch` and `branchNaming: 2` together, in one write that succeeds only when the execution has no branch (attribute absent or null).
- The step reads the execution first and classifies only when no branch is recorded.
- When the write loses, it reads again and returns the recorded name.
- When the write fails and the second read still shows no branch, the step fails and the durable runtime retries it. The run never continues with a name that is not on the record. When the retries are used up, the run fails through the existing failure path (ADR-002).
- The write carries no status condition and no run condition, on purpose. "No branch is recorded" is its one condition of its own; the record must exist, as for every execution update.
- An execution without `branchNaming` is on the old rule. Nothing ever changes the two attributes afterwards. No stored data is migrated (FR7.3).

**Consequences.**

- Two runs for one intent end with one recorded name (FR3.4). This covers a second start of a platform intent while the step of the first run is still running (ADR-002).
- A start after a failed run that had recorded the name does not classify again (FR3.7).
- An old execution whose caller-chosen branch looks like `feat/aidlc-x` stays on the old rule (FR3.5).
- A draft from before the upgrade has a branch and is never classified (FR7.4).
- If the step fails after the classification and before the write, its retry classifies once more. Still one recorded name.
- The write can land on an execution that was cancelled while the step ran. That is safe, for three reasons:
  - the step runs before any Git operation and performs none itself, so the step creates no remote branch;
  - the cleanup of that cancel found no branch and deleted nothing;
  - a later restart finds the recorded name, skips the step and uses it.
- Absent means the old rule, so a reader that drops the attribute fails silently. The unit branches get it from the meta of the run; the cleanup gets it from the record of the cleanup claim. Both are tested obligations (ADR-009).
- Security: the process store gains a condition, not a new writer; the write stays inside the run.

**Alternatives Rejected.**

- *Infer the rule from the name (`feat/aidlc-` means new).* Forbidden by FR3.5; caller-chosen old names can look new.
- *Only the `load-meta` marker.* A restart of an old intent creates a new run with the marker and would switch it to the new rule.
- *Write the name without a condition.* A second run could replace a name that Git operations already used.
- *Add a status or run condition to the write.* It would refuse a write that harms nothing, and a refused write would leave the restart to classify again.
- *A separate record for the rule.* A second source of truth for one number.

## ADR-007: Reserved sequence and uniqueness of the intent branch

**Context.** FR1.5, FR4.1 to FR4.4, `architecture` invariants I1 to I3. With a single hyphen before the unit suffix, the branch of one intent must never look like the unit branch of another.

**Decision.**

- Reserved sequence, stricter than the text of FR1.5: in an intent branch name, the word `unit` never directly follows a word of the form `s<digits>`. The generator joins the two words: "Add login s2 unit tests" gives `feat/aidlc-add-login-s2unit-tests`. The repair runs after the 60-character cut, so a cut cannot create the sequence.
- Uniqueness, in the step, on the name with its final type: the name is taken when another execution of the space has it recorded, or when the recorded branch of another execution matches the unit pattern of the candidate (FR4.3), or when a branch of that name exists in a repository of the intent, or when that lookup fails or has no answer after 5 seconds. A taken name gets the 8-character short id.

**Consequences.**

- The test "is this branch a unit branch of that intent" is exact for executions on the new rule, also when one intent branch is the beginning of another. The stricter form is needed for a branch that would end in `-s1-unit`: its unit branches would match the pattern of the shorter intent.
- The short id is hexadecimal and cannot form the sequence.
- A branch left in a repository by a deleted intent is never continued by a new intent (FR4.4).
- Known limits: two intents started at the same moment can both find the name free; the listing reads at most 1000 executions. Both exist today.
- Security: the lookup uses the source control service and its credentials; the step holds none.

**Alternatives Rejected.**

- *Only forbid the literal `-s<n>-unit-`.* Leaves the case of a name that ends in `-s<n>-unit`.
- *Drop the word `unit` from the slug.* Changes more titles than needed.
- *Always append the short id.* Makes every name longer for a rare case; FR4.1 forbids it.
- *Keep the double hyphen for unit branches.* Breaks Conventional Branch, which is the point of the feature.

## ADR-008: Unit slug and unit branch

**Context.** FR5.1 to FR5.5, `architecture` D6. A unit name such as `API_Gateway` is not valid in a Conventional Branch name. The orchestrator builds the unit branch in plain code outside a durable step, so the function must be pure over checkpointed inputs.

**Decision.**

- For an execution on the new rule the unit branch is `<intent branch>-s<section number>-unit-<unit slug>`. For the old rule it stays `<branch>--s<k>-unit-<name>`.
- The unit slug is the unit name normalised by the slug rule. A unit whose name already is its slug always keeps it.
- Inside one section, a unit whose slug is empty, or equals the slug of another unit of the section, gets `-` and the first 6 hexadecimal characters of a hash of its exact name appended (or the hash alone when the slug is empty).
- Inputs are the checkpointed meta (branch and naming rule), the section number and the unit names of the section. Only the branch uses the slug; plan, session, records and pull request keep the unit name.

**Consequences.**

- `API_Gateway` works on `...-s1-unit-api-gateway` (FR5.2). `Api` and `api` get two branches: `api` keeps `...-unit-api`, `Api` gets `...-unit-api-<hash>` (FR5.3).
- The branch is the same on every lane run, retry and replay (FR5.4).
- The longest possible unit branch is about 160 characters (FR5.5). Provider limits are not verified from provider documentation (OQ8).
- Known limit: a unit whose name is not already a slug can get a different branch if a later re-plan adds or removes a sibling with the same slug.
- Security: the unit name is untrusted text from a plan; it reaches the branch only through the slug rule and a hexadecimal hash.

**Alternatives Rejected.**

- *Always append the hash.* Stable in every case, but breaks the pass criterion of FR5.2.
- *Number colliding units in plan order.* The order can change between plans.
- *Refuse plans with colliding names.* A naming rule should not fail a plan.
- *Store the slug on the unit record in a new durable step.* A new step in the lane path for a pure function.

## ADR-009: Cleanup finds the branches of an intent by the exact pattern, and the rule crosses two Lambdas as an argument

**Context.** FR8.1, FR7.2, FR7.5, `architecture` D3. Cleanup lists every branch that starts with `<branch>--`. With a single hyphen, a plain prefix would also catch `feat/aidlc-add-login-page`, the branch of another intent. Cleanup is two existing files in two Lambdas:

- The sender, `lambda/shared/intent-branch-cleanup.js`, is imported only by the orchestrator. It runs on two paths: at the end of a run, and on the action `cleanup-branches` that the intents service requests after a cancel or a repair. The intents service imports no cleanup code.
- Both paths go through one helper of the orchestrator. The helper claims the cleanup in the process store and hands the sender the record that the claim returns. Neither path hands the sender the meta of the run.
- The family rule, `lambda/shared/unused-branch-cleanup.js`, is imported and executed only by the source-control Lambda, beside the provider adapters.
- Between them is the operation `delete-unused-branches`. The source control service does not read execution records.
- Today `load-meta` returns the whole execution record, and the cleanup claim returns the whole updated record. Both therefore carry any attribute of the record without naming it.
- The family rule keeps a branch that is the source of an open pull request. It does not look at pull requests that target a branch. Unit pull requests target the intent branch.

**Decision.**

- The operation `delete-unused-branches` gets one optional argument with the naming rule of the execution.
- The sender (part of component `v2-orchestrator`) sends it from the `branchNaming` of the record it is given. On both paths that is the record returned by the cleanup claim. For an execution without `branchNaming` it sends no argument.
- The family rule (part of component `source-control`) evaluates it. For the new rule it lists by the prefix `<branch>-s` and keeps only names that match the exact unit pattern from `branch-naming`. Without the argument, and for the old rule, it behaves as today.
- The source control service hands the argument to the family rule and therefore carries `branch-naming` in its package. Dependencies point one way: orchestrator, source control service, `branch-naming`.
- The five provider adapters are not changed: their listing function takes any prefix.
- **"`branchNaming` reaches both consumers" is a tested obligation.** Two tests, each for an execution recorded with `branch` and `branchNaming: 2`:
  - *Restart run.* A new run starts on that execution. The `load-meta` result carries `branchNaming`, and unit branches are built by the new rule.
  - *Cleanup.* The record returned by the cleanup claim carries `branchNaming`, and the sender sends the argument. This guards both cleanup paths, because both use the claim record. The test runs against the real store harness, not a mocked claim.

**Consequences.**

- The cleanup of `feat/aidlc-add-login` leaves `feat/aidlc-add-login-page` and `feat/aidlc-add-login-stats`.
- Old and new executions live side by side: new names never contain `--`, and old names never match the new pattern of another intent because of ADR-007.
- The source-control Lambda is changed and redeployed by this feature, together with the orchestrator.
- The two tests need no change of the code they pin. They exist so that a later change which returns only selected attributes from `load-meta` or from the cleanup claim fails a test, instead of moving a new-rule execution to the old rule without any error.
- The restart-run test says nothing about cleanup, because the cleanup at the end of a run does not read the `load-meta` result.
- Version skew during a deploy, old orchestrator with new source control service: no argument, old rule, correct, because only old-rule executions exist then.
- Version skew during a deploy, new orchestrator with old source control service: the argument is ignored. For a new-rule execution the old listing finds no unit branch, so the family is the intent branch alone. That branch is deleted in a repository when it has no commit the base lacks and is not the source of an open pull request. No branch with work is deleted; the unit branches and their commits stay. Open unit pull requests that target the deleted intent branch can be closed by the provider. Accepted under ADR-011, with the providers that were checked.
- Listing on Azure DevOps has no test today; code generation adds one test per provider (FR8.2).
- Security: deletion stays conservative; in doubt a branch is kept. The source control service gains no database access.

**Alternatives Rejected.**

- *Plain prefix `<branch>-`.* Deletes branches of other intents; forbidden by FR8.1.
- *Take the unit branches from the unit records instead of listing.* `architecture` could not confirm that unit records survive every rewind; a missed branch would be left behind for ever.
- *Guess the rule from the branch name inside the family rule.* Forbidden by FR3.5.
- *Let the sender compute the family and send the list.* The sender cannot list a repository; only the source control service holds the provider credential.
- *Let the source control service read the execution.* A new database dependency for one number that fits in the request.
- *State that the attribute is carried, without a test.* Absent means the old rule, so a dropped attribute gives no error to notice.

## ADR-010: Create names no branch and refuses the `branch` parameter

**Context.** FR6.1 to FR6.4, `architecture` D5. Today create builds the name and accepts a caller-chosen one.

**Decision.** Create, for platform and native intents, records no branch. A request with a `branch` parameter is refused with status 400 and a message that the parameter was removed; nothing is written. `baseBranch` and `baseBranches` are unchanged. The create request type of the web application loses the field. The naming functions of the intents service are deleted; it imports the name checks it still needs for base branches from `branch-naming`.

**Consequences.**

- A draft returns `branch: null`.
- Existing tests that pin a caller-chosen name change with the behaviour (NFR9).
- This is a breaking change of the create request for API callers; the upgrade notes say so.
- Security: no caller-supplied text can become a branch name.

**Alternatives Rejected.**

- *Ignore the parameter silently.* A caller would believe the name was taken.
- *Keep the parameter for administrators.* A second naming path, against FR6.1.

## ADR-011: One pull request, no roll-out code

**Context.** OQ7, NFR7. `architecture` described an order that is safe during a deploy. The human answered: backend deploys before frontend, one PR, no specific code for roll-out. The Lambdas of one deploy are not updated at the same instant, so for a time old and new versions run side by side.

**Decision.**

- The change ships as one pull request with no setting, no switch and no ordering code. "No `branchNaming` means the old rule" and "no naming-rule argument means the old rule" exist because old intents need them, not as roll-out devices.
- Two limits are accepted for the deploy window (below).
- **Duration of the window.** It starts when the first Lambda of the deploy is updated. It lasts until the Terraform apply completes. A failed apply keeps it open until a later apply succeeds.
- **Upgrade notes.** They say: start no intents until the apply has succeeded. Both limits need an intent that is started inside the window, so this one instruction covers both. This is documentation, not roll-out code.

**Consequences.**

- **Accepted limit 1.** If the new intents service is live before the new orchestrator, an intent created and started in the window reaches an orchestrator without the step and has no branch at workspace set-up.
- **Accepted limit 2.** If the new orchestrator is live before the new source control service, the cleanup of a new-rule execution that ends or is cancelled in the window is done by the old family rule (ADR-009):
  - It sees the intent branch alone and deletes it in a repository where it is unused.
  - No branch with work is deleted. The unit branches and their commits stay.
  - Open unit pull requests that target the deleted intent branch can be closed by the provider.
  - Providers checked: GitHub only, from its documentation ("If the branch is associated with at least one open pull request, deleting the branch closes the pull requests"). GitLab, Bitbucket, Azure DevOps and CodeCommit were not checked. The same worst case is assumed for all five.
  - A restart or rewind creates the intent branch again. Whether a closed pull request can be reopened afterwards was not checked.
- An operator who follows the upgrade note meets neither limit. An operator whose apply fails must keep intents stopped until a later apply succeeds, or accept the two limits.
- Five Lambdas and the agent runtime image change in the same deploy: intents, orchestrator, classifier and source-control for the branch naming, and the agents Lambda because the shared model file it imports changes (ADR-004). The agents Lambda keeps its behaviour and adds no limit to the window.
- Nothing to remove after the roll-out.
- Security: none.

**Alternatives Rejected.**

- *Sequenced pull requests, consumers first.* Declined by the human.
- *A setting that turns the new rule on.* Forbidden by NFR7 and FR2.2.
- *Code that refuses starts while versions differ.* That is roll-out code, which the human declined; the upgrade note asks the operator for the same thing.

```yaml
decisions:
  - id: ADR-001
    title: 'One shared module owns every branch-name rule'
    status: accepted
    context: 'The naming rule is spread over the intents service, the orchestrator and the cleanup. FR8.6 asks for one copy; NFR8 forbids shared code that imports a workspace. No shared branch or slug helper exists to extend.'
    decision: 'lambda/shared/branch-naming.js holds the slug rule, the types, the fallback map, both name rules, both unit patterns and the name checks, as pure functions. All consumers import it.'
    consequences: 'Each string form is built in one place; naming tests need no service; only this module puts text into a branch name. It is packaged into four Lambdas: intents, orchestrator, classifier and source-control.'
  - id: ADR-002
    title: 'The name is chosen in a durable orchestrator step behind the run claim, not in the start request'
    status: accepted
    context: 'Human decision at the first summary checkpoint. Supersedes FR2.1, FR3.1 and FR3.6. Runs in progress must replay unchanged (NFR6). The third review found that a step directly after load-meta is outside the failure path, delays the first timeline event and lengthens the time without a run claim.'
    decision: 'One function, called by both engines behind their run claim and after the existing workspace event, before any Git operation: step resolve-branch in the platform engine (after mint-run-id, before workspace initialization) and step native-resolve-branch in the native loop (after native-claim, before the prepare job). Entered only when the checkpointed load-meta result has the marker branchResolutionVersion, no branch and status CREATED. No new event. Start is unchanged and does not return the name.'
    consequences: 'Runs begun before the upgrade never enter the step and keep the names and order of their operations. A started intent can show branch null until the step has run. The start request cannot be slowed by the model. A step that fails after its retries ends in FAILED with a reason and the failure event through the existing failure path, and a new start runs the step again. During the step a second platform start is admitted and one name is recorded, a native resume is refused with 409, and a cancel is admitted and deletes no branch; all three as today during workspace initialization. Four tests pin failure, cancel, second start and native resume. Not traced: what the platform run does after a cancel during workspace initialization.'
  - id: ADR-003
    title: 'The classifier is a separate Lambda with one internal action and no route'
    status: accepted
    context: 'OQ1. The human chose a separate Lambda and dropped its route. NFR3 asks for one model destination. Committed attachment keys are built from the intent id.'
    decision: 'New Lambda branch-type-classifier, invoked Lambda to Lambda by the step, without database access. The request names the execution id and the intent id. Called for platform and native intents, as FR2.2 and FR2.9 require.'
    consequences: 'Model permission sits in one small component. No route authorization exists or is needed. An unreachable classifier gives the fallback. The classifier refuses and does not read any attachment key outside the committed prefix of the intent in the request. Its role needs the plain and the versioned read on that prefix.'
  - id: ADR-004
    title: 'Model, destination, permission, settings and credentials'
    status: accepted
    context: 'OQ2. The human asked for a multimodal model. The alias resolves to a cross-region inference profile or to what an override names. lambda/shared/bedrock-models.js is the model discovery of the pickers and exports the prefix function; the agents Lambda imports it. AWS documents that a role needs the profile and the model in each destination region, that destinations depend on profile and source region, that no apac. profile exists for Haiku 4.5, and that every Haiku 4.5 id ends in -v1:0.'
    decision: 'Alias haiku, resolved by one shared function for the agent runtime, the classifier and the deploy; Terraform calls it at plan time and holds no copy. The resolution moves into bedrock-models.js beside the discovery, on purpose. Permission: the profile in the Bedrock region, the model in any region and without a region, both limited to that profile. A target that cannot be derived gets no permission and the plan does not fail. The built-in haiku entry becomes anthropic.claude-haiku-4-5-20251001-v1:0. The prefix function is unchanged. Own role, no key, no gateway, no new setting. A refused call is reported as denied.'
    consequences: 'One alias resolution. Content can be processed in any destination region AWS defines for the profile from the configured Bedrock region. The corrected haiku id also applies to agents; a gateway installation without a haiku override must check that its gateway serves it. The agents Lambda is redeployed with unchanged behaviour. In ap- regions and with a non-derivable override every intent takes the fallback until the operator sets the alias. Gateway and key installations get a direct Bedrock call or the fallback. Not verified: the short Haiku id, PDF input for Haiku 4.5.'
  - id: ADR-005
    title: 'Classifier input, cut rule, untrusted content and time limit'
    status: accepted
    context: 'OQ3, OQ4, FR2.3 to FR2.5, FR2.8, NFR2, NFR3.'
    decision: 'Title, description, scope and file names in full; text files as text; PDFs as documents; images as images; office files by name. One fixed cut rule with one log entry. Content passed as data; answer accepted only as one of the four types. One attempt, 20 seconds including attachment reading.'
    consequences: 'Injected instructions end in a valid type or the fallback. No intent text in logs. A cut never fails the classification.'
  - id: ADR-006
    title: 'The naming rule is recorded on the execution, with the name, in one conditional write'
    status: accepted
    context: 'OQ6, FR3.4, FR3.5, FR3.7. The rule must outlive a run and never be guessed from a name. The store adds lease and owner conditions only to writes that set the status or the run id.'
    decision: 'The step records branch and branchNaming 2 in one write that succeeds only when no branch is recorded. The write carries no status or run condition, on purpose. When the write fails and no branch is recorded on the second read, the step fails and is retried; when the retries are used up the run fails through the existing failure path. Absent branchNaming means the old rule.'
    consequences: 'One recorded name per intent, also for two runs that overlap; no second classification after a recorded name; old executions and old drafts stay on the old rule; no data migration. A write that lands on an execution cancelled while the step ran is safe: the step creates no remote branch, the cleanup of the cancel found no branch, and a restart uses the recorded name. A dropped attribute fails silently, so carrying it is a tested obligation.'
  - id: ADR-007
    title: 'Reserved sequence and uniqueness of the intent branch'
    status: accepted
    context: 'FR1.5, FR4.1 to FR4.4, invariants I1 to I3.'
    decision: 'The word unit never directly follows s<digits> in an intent branch; the generator joins the two words. A name is taken by a recorded name, a unit-pattern match, a branch in a repository, or a failed lookup; a taken name gets the short id.'
    consequences: 'The unit-branch test is exact for the new rule. Simultaneous starts and the limit of 1000 executions remain as known limits.'
  - id: ADR-008
    title: 'Unit slug and unit branch'
    status: accepted
    context: 'FR5.1 to FR5.5, decision point D6. The function runs outside a durable step.'
    decision: 'Unit branch is <intent branch>-s<section>-unit-<unit slug>. The slug is the normalised unit name; colliding or empty slugs get a 6-character hash of the exact name; a name that is already a slug never changes.'
    consequences: 'Stable branches over retries and replays; at most about 160 characters; a non-slug unit name can shift if a colliding sibling appears in a re-plan.'
  - id: ADR-009
    title: 'Cleanup finds the branches of an intent by the exact pattern, and the rule crosses two Lambdas as an argument'
    status: accepted
    context: 'FR8.1, FR7.2, FR7.5, decision point D3. The sender runs in the orchestrator; both cleanup paths hand it the record of the cleanup claim; the family rule runs in the source-control Lambda; the source control service reads no execution record. Absent branchNaming means the old rule.'
    decision: 'delete-unused-branches gets an optional naming-rule argument. The sender, part of v2-orchestrator, sends it from branchNaming of the claim record. The family rule, part of source-control, evaluates it: new rule lists by <branch>-s and keeps exact pattern matches; old rule and absent argument as today. Two tests pin that branchNaming reaches both consumers: a restart run through load-meta for the unit branches, and the cleanup claim on the real store harness for both cleanup paths.'
    consequences: 'Branches of other intents are never deleted; old and new executions live side by side; the source-control Lambda is redeployed with the orchestrator; a later projection of either record fails a test; a new orchestrator with an old source control service can delete an unused intent branch, which can close open unit pull requests that target it.'
  - id: ADR-010
    title: 'Create names no branch and refuses the branch parameter'
    status: accepted
    context: 'FR6.1 to FR6.4, decision point D5.'
    decision: 'Create records no branch and answers 400 to a branch parameter. Base branch parameters unchanged. The web application drops the field.'
    consequences: 'A draft has branch null. Breaking change for API callers, stated in the upgrade notes. No caller text reaches a branch name.'
  - id: ADR-011
    title: 'One pull request, no roll-out code'
    status: accepted
    context: 'OQ7, NFR7. Human answer: one PR, no specific code for roll-out. Old and new Lambda versions run side by side during a deploy.'
    decision: 'One pull request, no setting, no switch, no ordering code. The deploy window lasts until the Terraform apply completes; a failed apply keeps it open. The upgrade notes say to start no intents until the apply has succeeded.'
    consequences: 'Two accepted deploy-window limits. One: an intent started on the old orchestrator has no branch. Two: a cleanup done by the old source control service can delete an unused intent branch; no branch with work is deleted, but open unit pull requests that target it can be closed by the provider. Checked for GitHub only; GitLab, Bitbucket, Azure DevOps and CodeCommit not checked. Five Lambdas and the agent runtime image change in the same deploy; the agents Lambda keeps its behaviour.'
```
