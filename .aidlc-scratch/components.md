# Components: Conventional Branch names for AI-DLC branches

## Sources

- `requirements`: FR1 to FR9, NFR1 to NFR10, open questions OQ1 to OQ8 and OQ10.
- `architecture`: bounded contexts, invariants I1 to I6, decision points D1 to D6, the replay analysis.
- `component-inventory`: where the naming rule lives today and which tests pin it.
- `team-practices`: tests alongside code, no coverage floor, one integration branch.
- The code quality assessment of the reverse-engineering stage, and the reviewer guidance to extract what can be extracted into `lambda/shared`.
- Human answers in this stage: classifier as a separate Lambda; "what makes sense, no over-design" for shared code; one PR and no roll-out code; a multimodal model; PDFs and images sent as documents and images.
- Human change at the first summary checkpoint: the classification runs in a durable step of the orchestrator run, not in the start request; no dedicated route; start does not return the name. This supersedes FR2.1, FR3.1 and FR3.6 of `requirements` (see `decisions`, ADR-002).
- Human request at the first review gate: "fix the major findings". The two Major findings of that review are applied: the cleanup is modelled as two files in two Lambdas, and the model destination, the permission and the settings of the classifier are stated as the alias resolution really works. The Minor findings of that review are not applied.
- Human changes at the second summary checkpoint, all applied and confirmed with "Looks correct":
  - two tests that pin `branchNaming`;
  - the corrected wording of the second deploy-window limit, with the providers that were checked;
  - the duration of the deploy window and one sentence for the upgrade notes;
  - one copy of the alias resolution, also for Terraform;
  - the source of the regions in the model permission, and what a deploy does for an override it cannot derive;
  - a check of the built-in `haiku` target per geo and of its id form.
- Human request at the second review gate: apply the Minor findings, wording only, no change of the design. Applied and confirmed with "Looks correct".
- Human request at the third review gate: "Please do not overdesign. Are 14 components really needed? Do we reuse/extend existing ones and only create new ones when needed? Also fix the major finding." Applied in this revision and confirmed with "Looks correct":
  - the component list goes from 14 to 8, of which 2 are new; the other 6 are existing components that are extended; Terraform wiring and documentation are listed as supporting changes, not as components;
  - the Major finding of that review is fixed: the step moves behind the run claim in both engines, inside the existing failure path (`decisions`, ADR-002);
  - the Minor findings 2 to 5 of that review are not applied; the human asked for the Major finding only.
- Read on 2026-12-21: the AWS documentation on inference profiles (prerequisites, supported profiles), the AWS model card of Claude Haiku 4.5, and the GitHub documentation on deleting a branch.

No answer in this stage came from team knowledge.

This stage decides components, their boundaries and who owns which data. It does not decide deployment units, the technology stack or NFR patterns.

## Component Summary

The rule of this list: extend the existing owner of a responsibility; create a component only when no owner exists.

| # | Component | New or existing | Runs in | One-line purpose |
| - | --------- | --------------- | ------- | ---------------- |
| 1 | `branch-naming` | **New**, shared module | intents, orchestrator, classifier and source-control Lambdas | The one place that knows how branch names are built and recognised, for the old rule and the new rule. `lambda/shared` has no branch or slug helper today to extend. |
| 2 | `branch-type-classifier` | **New** Lambda | its own Lambda | Reads the intent material and asks the model for one of four types. No route, no database access. Human decision. |
| 3 | `v2-orchestrator` | Existing, extended | orchestrator Lambda | Gains the step that chooses and records the name, builds unit branches through `branch-naming`, and sends the naming rule with its cleanup requests. |
| 4 | `source-control` | Existing, extended | source-control Lambda | Accepts the naming rule on `delete-unused-branches`; its family rule recognises the branches of an intent by the exact pattern. Provider adapters unchanged. |
| 5 | `process-store` | Existing, extended | orchestrator Lambda (for this change) | One new condition on the execution write: "only when no branch is recorded". |
| 6 | `intents-api` | Existing, extended | intents Lambda | Create chooses no branch and refuses a `branch` parameter. Start is unchanged. |
| 7 | `model-aliases` | Existing shared file, extended | classifier Lambda, agent runtime, agents Lambda, Terraform plan | The model alias table moves into the existing `lambda/shared/bedrock-models.js`; the agent runtime drops its private copy. |
| 8 | `frontend-intent-ui` | Existing, extended | browser | No `branch` in the create request; the timeline recognises both name forms. |

What the earlier list of 14 became:

| Earlier entry | Now |
| ------------- | --- |
| `branch-resolution` | Part of `v2-orchestrator`. The step is a function of that workspace. Whether it gets a file of its own is left to code generation. |
| `intent-branch-cleanup` | Part of `v2-orchestrator`. It is an existing file that only the orchestrator imports. |
| `unused-branch-cleanup` | Part of `source-control`. It is an existing file that only the source-control Lambda runs. |
| `agentcore-runtime` | Part of `model-aliases`. The runtime is a consumer that drops its private copy of the table. |
| `infrastructure`, `documentation` | The section "Supporting changes" below. Wiring and pages, not components. |

No behaviour is added or dropped by the regrouping.

```yaml
components:
  - id: branch-naming
    name: Branch naming module
    kind: new
    context: Shared Kernel
    location: lambda/shared/branch-naming.js
    runs_in: [intents Lambda, orchestrator Lambda, classifier Lambda, source-control Lambda]
    description: 'Pure functions and constants for every branch name the platform generates or recognises. No I/O, no imports from a workspace.'
    responsibilities:
      - 'Slug rule of FR1.3 (lowercase letters, digits, single hyphens, diacritics removed, at most 60 characters, no hyphen at either end)'
      - 'Type vocabulary: feat, fix, chore, hotfix; strict validation of a classifier answer (FR2.4)'
      - 'Fallback map from scope to type (FR2.6), including the base scope of a composed selection'
      - 'Intent branch builder for the new rule, with the reserved-sequence repair (FR1.5) and the short-id suffix (FR4.1)'
      - 'Unit branch builder for both rules, selected by the naming rule of the execution (FR5.1, FR7.2)'
      - 'Unit slug rule with stable disambiguation of colliding or empty slugs (FR5.2, FR5.3)'
      - 'Unit-branch pattern and listing prefix for both rules, used by the family rule of cleanup and by the uniqueness check (FR8.1, FR4.3)'
      - 'Name checks: Git rules, Conventional Branch rules, maximum length (FR1.4, FR5.5)'
      - 'Naming-rule constant: 2 for the new rule; absent means the old rule (FR3.5)'
    interfaces:
      - 'intentBranch({ type, title, description, intentId, withId }) -> string'
      - 'fallbackType({ scope, policyScope, composedGrid }) -> { type, way }'
      - 'acceptType(answer) -> type or null'
      - 'unitBranch({ branch, branchNaming, sectionIndex, unitName, sectionUnitNames }) -> string'
      - 'unitBranchPrefix({ branch, branchNaming }) -> string'
      - 'isUnitBranchOf({ branch, branchNaming }, candidate) -> boolean'
      - 'isTakenBy(candidate, recordedBranches) -> boolean'
    depends_on: []

  - id: branch-type-classifier
    name: Branch type classifier
    kind: new
    context: Intent Lifecycle (supporting)
    location: lambda/branch-type-classifier/
    runs_in: [classifier Lambda]
    description: 'A Lambda with one internal action. It receives the material of an intent, reads the attachment files, asks the model for the branch type, and returns a validated type or a reason. It has no API route, reads and writes no database, and is the only component allowed to call the model for this purpose.'
    responsibilities:
      - 'Accept only the internal action, invoked Lambda to Lambda; IAM is the boundary for who may call'
      - 'Refuse any attachment reference whose key is not under the committed attachment prefix of the intent in the request (intent-attachments/committed/<intent id>/), and do not read it. Committed attachment keys are built from the intent id'
      - 'Read each accepted attachment by key and version from attachment storage, inside its own time limit'
      - 'Build the model input: title, description, scope and file names in full; text files as text; PDFs as documents; images as images; office files by file name only (FR2.3)'
      - 'Apply the one fixed cut rule and write one log entry when it cut (FR2.8)'
      - 'Pass all intent material as data, apart from a fixed instruction (NFR2)'
      - 'Resolve the haiku alias through model-aliases, from the Bedrock region and the alias override it is given as settings, and call Amazon Bedrock in that region with its own role'
      - 'Make one model call, no retry (FR2.5)'
      - 'Return the type only when the answer is exactly one of the four types; otherwise return a reason (FR2.4)'
      - 'Tell a refused model call (no permission, no model access, a blocked destination region) apart from other failures in the reason and in the log, so a missing permission is visible and not a silent fallback for every intent'
      - 'Write no title, description or attachment text to logs (NFR3)'
    interfaces:
      - 'request: { action: classify-branch-type, executionId, intentId, title, description, scope, attachments: [{ s3Key, s3VersionId, filename, mimeType, size }] }'
      - 'response: { ok: true, type, inputCut } or { ok: false, reason: failed | rejected | unavailable | denied, inputCut }'
    depends_on:
      - branch-naming
      - model-aliases

  - id: v2-orchestrator
    name: Intent orchestrator
    kind: extended
    context: Orchestration
    location: 'lambda/v2-orchestrator/ and lambda/shared/intent-branch-cleanup.js (an existing file that only the orchestrator imports)'
    runs_in: [orchestrator Lambda]
    description: 'The durable run of an intent, with its two engines: the platform engine (index.js) and the native loop (native.js). It gains one step that chooses and records the branch name, stops building unit branch names itself, and sends the naming rule with its cleanup requests. It is the only writer of the branch and of the naming rule of an execution.'
    responsibilities:
      - 'Add the marker branchResolutionVersion to the result of load-meta'
      - 'Carry branchNaming of the execution record in the result of load-meta, in every run, so a later run of a new-rule execution builds its unit branches by the new rule (a tested obligation, see Test obligations)'
      - 'Placement in the platform engine: the step resolve-branch runs inside the existing try block, after mint-run-id (the run claim) and after the existing event v2.workspace.initializing, before workspace initialization, which is the first Git operation'
      - 'Placement in the native loop: the step native-resolve-branch (the naming rule of that module) runs in prepare, after native-claim (the run claim) and after the existing event v2.workspace.initializing, before the prepare job'
      - 'One function, called from both places. It is entered only when the checkpointed load-meta result has the marker, has no branch and has status CREATED'
      - 'Step body: read the execution again with a consistent read; when a branch is recorded, return it without classifying (FR3.2, FR3.7, FR7.4)'
      - 'Step body: call the classifier once, with a limit of 20 seconds that covers input preparation; give up at the limit (FR2.5)'
      - 'Step body: on failure, time limit, rejected answer, refused model call or missing classifier, take the fallback type from branch-naming (FR2.6, FR2.7, FR2.9)'
      - 'Step body: build the name with its final type, then check uniqueness: recorded branches of the space including the unit-pattern match, then the repositories of the intent with a limit of 5 seconds; in doubt add the short id (FR4.1 to FR4.4)'
      - 'Step body: record branch and branchNaming in one conditional write that succeeds only when no branch is recorded; when it loses, read again and return the recorded name (FR3.4, FR3.7)'
      - 'The write has that one condition of its own, and the record must exist, as for every execution update of the store today. It carries no status condition and no run condition, on purpose. This is safe for an execution that was cancelled while the step ran: the step performs no Git operation, the cleanup of that cancel found no branch and deleted nothing, and a later restart finds the recorded name, skips the step and uses it'
      - 'When the write fails and the second read still shows no branch, the step fails. The run never continues with a name that is not on the record'
      - 'A step that still fails after the retries of the durable runtime reaches the existing failure path of its engine: status FAILED, a failure reason on the intent, the event v2.execution.failed. No new failure path is added'
      - 'Emit no new event: the existing workspace event is emitted before the step, so the first timeline event follows the start as fast as today'
      - 'Write one log entry that says how the type was chosen and, for a fallback, why; no intent text (FR2.10, NFR10)'
      - 'Merge the step result into the meta of the run, so workspace set-up, unit branches and delivery use it'
      - 'Build every unit branch through branch-naming, with the naming rule taken from the checkpointed meta (FR5.4)'
      - 'Cleanup, on both of its paths (the end of a run, and the action cleanup-branches that the intents service requests after a cancel or a repair): one helper claims the cleanup in the process store and hands the claimed record to the sender in intent-branch-cleanup.js; neither path reads the meta of the run for this'
      - 'The sender sends the naming rule of the execution as a new argument of delete-unused-branches, taken from branchNaming of the claimed record; it sends no argument for an execution without branchNaming, so an old execution is requested exactly as today (FR7.2). The lease margin, the per-repository results and the log entry stay as they are'
      - 'Keep the name and the order of every existing durable operation (NFR6)'
    interfaces:
      - 'resolveBranch({ meta, store, classify, sourceControlOperation, logger }) -> { branch, branchNaming }, called by both engines'
      - 'delete-unused-branches request to the source control service: branch, base branch, deadline, and new: the naming rule'
    depends_on:
      - branch-naming
      - branch-type-classifier
      - process-store
      - source-control

  - id: source-control
    name: Source control service
    kind: extended
    context: Source Control Integration
    location: 'lambda/source-control/ and lambda/shared/unused-branch-cleanup.js (an existing file that only this Lambda runs)'
    runs_in: [source-control Lambda]
    description: 'The Lambda that holds provider credentials and runs provider operations. Its family rule decides which branches form the family of an intent in one repository and deletes the family only as a whole. The family rule stops knowing the separator itself. The five provider adapters do not change.'
    responsibilities:
      - 'Accept the new optional naming-rule argument of delete-unused-branches and hand it to the family rule; an unknown value is refused, an absent one means the old rule'
      - 'Family rule with the new-rule argument: list by the prefix from branch-naming and keep as family only the intent branch and the names that match the exact unit pattern (FR8.1)'
      - 'Family rule without the argument, and for the old rule: list by the double-hyphen prefix exactly as today (FR7.2, FR7.5)'
      - 'Keep the whole-or-nothing rule per repository, the deadline and the deletion order'
      - 'Serve branch-head for the uniqueness check of the step, as it does today for the intents service'
      - 'List branches by prefix through the existing adapter function of each of the five providers (FR8.2)'
      - 'Carry branch-naming in its package, because the exact unit pattern is evaluated here'
      - 'Never read the execution record; it learns the rule only from the argument'
    depends_on:
      - branch-naming

  - id: process-store
    name: Process store
    kind: extended
    context: Shared Kernel
    location: lambda/shared/v2-process-store.js
    runs_in: [orchestrator Lambda, for this change]
    description: 'The persistence helper of execution records. It gains one write condition.'
    responsibilities:
      - 'Offer a condition on the execution update that holds only when the record has no branch (attribute absent or null)'
      - 'Persist the new attribute branchNaming with the branch'
      - 'Return branchNaming with the record of the cleanup claim, as it returns every attribute today (a tested obligation, see Test obligations)'
    depends_on: []

  - id: intents-api
    name: Intents service
    kind: extended
    context: Intent Lifecycle
    location: lambda/intents/
    runs_in: [intents Lambda]
    description: 'The API of intents. It stops naming branches. It imports no cleanup code: after a cancel or a repair it asks the orchestrator for the action cleanup-branches, as today.'
    responsibilities:
      - 'Create (platform and native): record no branch; refuse a branch parameter with status 400 and write nothing (FR6.1, FR6.2)'
      - 'Start: unchanged; status 202, no classification, no lookup, no branch write'
      - 'Remove its own slug, name and uniqueness functions; import name checks for base branches from branch-naming'
      - 'Return branch null for a draft and for a started intent whose step has not yet run'
      - 'Delivery keeps using the recorded name (FR8.4)'
    depends_on:
      - branch-naming
      - process-store
      - v2-orchestrator

  - id: model-aliases
    name: Model alias resolution
    kind: extended
    context: Shared Kernel
    location: 'lambda/shared/bedrock-models.js (existing file), with its consumer lambda/agentcore/model-resolver.js'
    runs_in: [classifier Lambda, agent runtime, agents Lambda, Terraform plan]
    description: 'The alias table (opus, sonnet, haiku), its override from the installation setting, the region prefix, the resolution of an alias to a model id, and the answer to the question which inference profile and which underlying model a role must be allowed to call. What exists today: the table, the override and the resolution are only in lambda/agentcore/model-resolver.js, with a private copy of the region-prefix function. lambda/shared/bedrock-models.js is the model discovery of the model pickers (listClaudeModels, listCodexModels); it exports the region-prefix function and the picker uses it. It is imported by the agents Lambda and by three files of the agent runtime. The table, the override and the resolution move into this shared file, the private copy of the prefix function in model-resolver.js disappears, and model-resolver.js keeps what is specific to the coding CLIs. Discovery and alias resolution share the file on purpose: both answer which Bedrock model ids the installation uses and both need the same prefix function. The file has no import today and stays free of the AWS SDK and of workspace imports, so the classifier, the agent runtime, the agents Lambda and a plan-time program can all import it.'
    responsibilities:
      - 'Resolve an alias to a model id, with the override of the existing installation setting bedrock_model_aliases'
      - 'Give a bare Anthropic target the prefix of the geo of the Bedrock region (us, eu, apac): the result is the id of a cross-region inference profile, not of a model in one region. The prefix function is not changed by this feature'
      - 'Use any other target as written (a prefixed id such as eu. or global., or the ARN of an inference profile)'
      - 'Tell what a role needs for an alias: the profile id and the underlying model id, when the resolved target is a prefix, a dot and an id that starts with anthropic. (the model id is the part from anthropic.); nothing for any other target (an ARN, a slash form, a non-Anthropic id)'
      - 'Hold the built-in haiku target in the id form the AWS model card documents: anthropic.claude-haiku-4-5-20251001-v1:0 (today the entry lacks -v1:0)'
      - 'Be the single copy of the table, of the region-prefix function and of the resolution; Terraform holds no second copy'
      - 'Keep the model discovery of the pickers as it is; the picker tests of the agents Lambda stay green'
      - 'Agent runtime as consumer: import the table, the override and the region prefix from this file instead of holding its own copy. The corrected built-in haiku target is the only change of this feature that reaches the model choice of the agents; the resolver tests that expect the short haiku id change with it. The runtime keeps using the intent branch and the unit branch it is given and never builds them'
    interfaces:
      - 'resolveModelAlias(alias, { region, overrides }) -> modelId'
      - 'modelGrantFor(alias, { region, overrides }) -> { profileId, modelId } or null'
    depends_on: []

  - id: frontend-intent-ui
    name: Intent screens of the web application
    kind: extended
    context: Presentation
    location: frontend/src/
    runs_in: [browser]
    description: 'Create, start and timeline of an intent. The web application has its own dependency tree and cannot import lambda/shared, so its timeline pattern is its own text.'
    responsibilities:
      - 'Remove branch from the create request type (FR6.3)'
      - 'Recognise feat, fix, chore and hotfix names with the aidlc- prefix in the timeline, next to aidlc/ and dlc/ (FR8.5)'
      - 'Show an intent whose branch is still null without error; the branch appears through the refresh the application already does on the workspace events of a starting run'
    depends_on:
      - intents-api
```

## Supporting changes

These are wiring and pages for the components above. They are not components and own no behaviour of their own.

**Terraform (`terraform/`).** No new installation setting. Terraform does not resolve the alias itself.

- Define the classifier Lambda with a time limit a little above 20 seconds.
- Pass the Bedrock region (the existing `bedrock_region`, which falls back to the deployment region) and the alias override (the existing `bedrock_model_aliases`) to the classifier Lambda. Today the alias override reaches only the agent runtime; the Bedrock region reaches the agent runtime and the agents Lambda.
- Ask `model-aliases` at plan time what the role needs: a Node program called through the external data source, the way the Lambda packaging already calls one, receives the same two settings and returns the profile id and the model id, or two empty values.
- With a result: allow `bedrock:InvokeModel` on three resources. First, the inference profile in the Bedrock region. Second, the underlying model in any region (region wildcard on the model resource). Third, the same model without a region, which `global.` profiles need. The second and the third only when the call is made through that one profile (condition `bedrock:InferenceProfileArn`).
- Without a result (an override the function cannot derive): grant no model permission. The plan does not fail.
- Read the result with a default of empty, so the Terraform tests that mock the external data source with fixed keys stay unchanged.
- Allow the classifier to read intent attachments and nothing else in storage: `s3:GetObject` and `s3:GetObjectVersion`, limited to `intent-attachments/committed/*`. The versioned read is needed because attachments are read by key and version; the role of the agent runtime has the same pair for the same prefix today.
- Allow the orchestrator to invoke the classifier and give it the function name.
- Confirm that the orchestrator may list the executions of a space; add the permission when it is missing.
- Add no API route.

**Documentation (`docs/`).**

- Describe the new names, unit branches, how the type is chosen and what existing intents keep (FR9.1).
- Say that create refuses `branch`, that a draft has no branch, and that the name is chosen in a step of the run before the first Git operation (FR9.2 as changed by ADR-002).
- Upgrade notes on branch rules and CI filters (FR9.3).
- Upgrade notes: start no intents until the Terraform apply has succeeded; say what can happen otherwise (the two limits of ADR-011).
- Upgrade notes: the built-in `haiku` id that agents send changes to the documented form; an installation with a gateway and no `haiku` override must check that its gateway serves that id.
- State where intent content goes, in the wording of the section External Dependencies (FR9.4).
- Settings documentation of `bedrock_model_aliases`: the `haiku` alias now also serves the branch type classifier; in a Bedrock region that starts with `ap-` the built-in target names no existing profile, so set `haiku` to a profile that exists for the region (`global.`, `au.`, `jp.`, `in.`); an override in a form the deploy cannot derive (a profile ARN, a slash form, a non-Anthropic id) gives the classifier no permission and every intent takes the type of its scope.
- `docs/using-the-platform/bedrock-gateway.md`, section Model aliases: the table of built-in targets shows the short `haiku` id and gets the documented one; the sentence that an `anthropic.` id gets `us.`, `eu.` or `apac.` is kept in line with the settings documentation.
- Record, per prefix (`us`, `eu`, `apac`), the result of the model card check that code generation repeats.

## Component Diagram

```mermaid
flowchart LR
  subgraph IL[intents Lambda]
    API[intents-api]
  end
  subgraph OL[orchestrator Lambda]
    ORCH[v2-orchestrator: step, unit branches, cleanup sender]
    STORE[process-store]
  end
  subgraph CL[classifier Lambda]
    CLS[branch-type-classifier]
  end
  subgraph SL[source-control Lambda]
    SC[source-control: operations and family rule]
  end
  NAM[branch-naming, packaged into four Lambdas]
  MOD[model-aliases, shared file]
  UI[frontend-intent-ui] -->|create, start| API
  API -->|start hand-off, cleanup-branches| ORCH
  ORCH -->|conditional write, cleanup claim| STORE
  ORCH -->|internal call, 20 s| CLS
  ORCH -->|branch-head, 5 s| SC
  ORCH -->|delete-unused-branches with naming rule| SC
  CLS --> MOD
  CLS --> MODEL[(Amazon Bedrock inference profile)]
  CLS --> FILES[(attachment storage)]
  SC --> GIT[(five Git providers)]
  API --> NAM
  ORCH --> NAM
  CLS --> NAM
  SC --> NAM
  TF[Terraform plan] -.->|what the role needs| MOD
  RT[agent runtime] -.->|alias table| MOD
  AGL[agents Lambda] -.->|model discovery, unchanged| MOD
```

Text form of the diagram:

1. The web application sends create and start to the intents service. Neither names a branch.
2. The intents service hands a started intent to the orchestrator, as today. After a cancel or a repair it asks the orchestrator for the action `cleanup-branches`, as today. It does not call the cleanup itself.
3. The orchestrator loads the execution (`load-meta`), claims the run, emits the existing workspace event, and then runs the step when the execution has no branch.
4. The step asks the classifier for a type, builds the name with `branch-naming`, checks the recorded names through the process store and the repositories through the source control service, and records the name with one conditional write. Only then does workspace set-up begin.
5. The classifier accepts only attachment keys of the intent, reads those files, resolves the model through `model-aliases`, and calls the model.
6. At plan time, Terraform asks the same `model-aliases` module what the role of the classifier must be allowed to call. The agent runtime imports the alias table from it. The agents Lambda keeps importing the same file for the model discovery of its picker; nothing changes for it except that it is packaged again.
7. From then on the orchestrator builds unit branches with `branch-naming` and passes names to the agent runtime inside its commands.
8. Cleanup has two halves in two Lambdas. In the orchestrator, both paths claim the cleanup in the process store and hand the claimed record to the sender, which sends `delete-unused-branches` with the naming rule of the execution, once per repository. In the source control service, the family rule recognises the branches of the intent with `branch-naming` and deletes them only as a whole.
9. Dependencies point one way: orchestrator to source control service to `branch-naming`. Nothing in the source control service depends on the orchestrator.

## Which Lambda carries which shared module

| Shared file | Packaged into | Why |
| ----------- | ------------- | --- |
| `branch-naming` | intents Lambda | Name checks for base branches; refusal of `branch`. |
| `branch-naming` | orchestrator Lambda | The step, the unit branches. |
| `branch-naming` | classifier Lambda | The four types and the answer validation. |
| `branch-naming` | source-control Lambda | The exact unit pattern of FR8.1 is evaluated there. |
| `model-aliases` (`bedrock-models.js`) | classifier Lambda, agent runtime image | Alias resolution. |
| `model-aliases` (`bedrock-models.js`) | agents Lambda | Already packaged there today, for the model discovery of the picker. It uses no alias resolution. |
| `model-aliases` (`bedrock-models.js`) | (not packaged) Terraform plan | Read from the repository by the plan-time program. |
| `intent-branch-cleanup.js` (part of `v2-orchestrator`) | orchestrator Lambda | Its only caller. |
| `unused-branch-cleanup.js` (part of `source-control`) | source-control Lambda | Its only caller. |

Consequences for the deploy:

- The source-control Lambda is changed and redeployed by this feature. It is not a bystander.
- The agents Lambda is repackaged and redeployed by this feature, because the shared file it imports changes. Its behaviour does not change: the model discovery and the prefix function stay as they are, and its picker tests stay green. It adds no limit to the deploy window.
- In total five Lambdas (intents, orchestrator, classifier, source-control, agents) and the agent runtime image change in the same deploy.
- The orchestrator and the source control service change the `delete-unused-branches` operation together. The argument is optional in both directions:
  - **Old orchestrator, new source control service.** No argument arrives, so the old rule applies. Only old-rule executions exist at that moment. Correct.
  - **New orchestrator, old source control service.** The old service ignores the argument and lists by the double-hyphen prefix. For a new-rule execution it finds no unit branch, so the family it sees is the intent branch alone.
    - It deletes that branch in a repository when the branch has no commit the base lacks and is not the source of an open pull request.
    - **No branch with work is deleted.** The unit branches of that repository and their commits stay.
    - Unit pull requests target the intent branch. The old rule checks only pull requests whose source is the branch, not those that target it. So **open unit pull requests that target the deleted intent branch can be closed by the provider.**
    - Providers checked: GitHub only, from its documentation ("If the branch is associated with at least one open pull request, deleting the branch closes the pull requests"). GitLab, Bitbucket, Azure DevOps and CodeCommit were not checked. The design assumes the same worst case for all five.
    - A later restart or rewind creates the missing intent branch again, as workspace set-up does today. Whether a closed pull request can be reopened afterwards was not checked.
- **How long the window lasts.** It starts when the first Lambda of the deploy is updated. It lasts until the Terraform apply completes. A failed apply keeps it open until a later apply succeeds.
- **What the operator does.** The upgrade notes say: start no intents until the apply has succeeded. Both limits need an intent that is started inside the window, so this one instruction covers both. It is documentation, not roll-out code (`decisions`, ADR-011).
- Code generation checks, per the repository guidance on packaging, that each of the four Lambda packages really contains `branch-naming`.

## Entity Ownership

Ownership and shape only. Field types and storage details belong to later design.

| Entity | Fields this feature touches | Written by | Read by |
| ------ | --------------------------- | ---------- | ------- |
| Execution record | `branch`: text or null. `branchNaming`: the number 2, or absent. | `v2-orchestrator` (the step), once, in one conditional write. Never changed afterwards. Old records are not touched. | `intents-api`, `v2-orchestrator` (run meta, and the record of the cleanup claim), the agent runtime |
| Run meta (the checkpointed result of `load-meta`) | `branchResolutionVersion`: the number 1. Not stored on the record. `branchNaming`: carried from the record. | `v2-orchestrator` | `v2-orchestrator` only, to decide whether the step exists in this run and how unit branches are built |
| Unit record | `branch`: text, as today. | `v2-orchestrator` | `intents-api`, delivery, the web application |
| Classification request (not stored) | execution id (for log correlation), intent id (for log correlation and as the bound for attachment keys), title, description, scope, attachment references | `v2-orchestrator` (the step) | `branch-type-classifier` |
| Classification result (not stored) | type or reason, and whether the input was cut | `branch-type-classifier` | `v2-orchestrator` (the step) |
| `delete-unused-branches` request (not stored) | branch, base branch, deadline, and new: the naming rule | `v2-orchestrator` (the cleanup sender) | `source-control` (the family rule) |
| Model grant (not stored; a plan-time value) | profile id and model id, or nothing | `model-aliases` | Terraform (supporting change) |

Rules of ownership:

- The naming rule of an execution is the `branchNaming` attribute, never the look of the name (FR3.5). An execution without the attribute is on the old rule for its whole life.
- The attribute has two consumers, and each gets it from a different place:
  - the unit branches of a run read it from the meta of the run, which `load-meta` fills from the record;
  - the cleanup, on both of its paths, reads it from the record that the cleanup claim returns.
- Absent means the old rule. A reader that drops the attribute therefore fails silently: the unit branches or the cleanup of a new-rule execution would use the old rule. For that reason "the attribute reaches both consumers" is a tested obligation and not only a statement (next section).
- The source control service never reads the execution record. It learns the rule only from the argument.
- The marker `branchResolutionVersion` and the attribute `branchNaming` are two different things with two different lifetimes. The marker belongs to one run and decides whether that run has the step. The attribute belongs to the execution and decides how its unit branches and its cleanup family are built.
- Only a validated type, a slug built by the slug rule and the hexadecimal short id ever become part of a name. No text from the model, the title or a file reaches a name by another way (NFR2).
- The classifier reads only attachment keys under the committed prefix of the intent named in the request. IAM limits who may call it; this check limits what one call may read.

## The step and the run claim

The step runs after the run is claimed, in both engines. While it runs, the intent is in the same state as during workspace initialization today: status `CREATED`, run claimed, the workspace event already on the timeline.

| Situation | What happens | New or as today |
| --------- | ------------ | --------------- |
| The classifier fails, is slow, is refused or is missing | The step takes the type of the scope. The step does not fail. | New (ADR-005) |
| The step itself fails after its retries (for example a missing permission to list branches, or a database error) | The throw reaches the existing `catch` of the engine and its `fail('orchestrator_error', …)`: status `FAILED`, the failure reason shown on the intent, the timeline event `v2.execution.failed`. The cleanup that follows a failure finds no branch and deletes nothing. | Existing failure path |
| Recovery from that failure | Start the intent again, as for any failed run. Start sets the status back to `CREATED`; the gate (marker, no branch, status `CREATED`) is met; the step runs again. | As today |
| Silence after the 202 | None added. The existing event ("Initializing workspace…" on the platform engine, "Preparing the workspace…" on the native loop) is emitted before the step. The classification and the lookup, up to about 25 seconds, are spent under that event. No new event type. | As today |
| Time between `load-meta` and the run claim | Milliseconds, as today. The step is not in it. | As today |
| A second start of a platform intent while the step runs | Admitted, as today for the whole `CREATED` phase. The second run replaces the run id in its own `mint-run-id`, and the later writes of the first run fail their condition. Both runs may classify. The conditional write ("no branch recorded") keeps one name; the run that loses reads the recorded name and uses it. | As today, plus the one-name rule |
| A native resume or second start while the step runs | Refused, as today after the claim: `orchestratorStartedAt` is set, so the start answers 409 `native_restart_unavailable`. | As today |
| A cancel while the step runs | Admitted, as today (`CREATED` is cancellable). The intent becomes `CANCELLED`. On the platform engine the cleanup request of the cancel finds no branch on the remote and deletes nothing. The step may still record a name on the cancelled intent; it performs no Git operation. | As today |

Not traced: what the platform run does after a cancel that arrived during workspace initialization (its next conditional write fails). This feature does not change that path; the step only precedes it.

## Test obligations stated by this design

These are obligations of the design, to be met in code generation. They are listed here because each one guards a boundary between two components, or a behaviour of the step that the review asked to be pinned.

| Obligation | What the test shows | Components |
| ---------- | ------------------- | ---------- |
| Restart run of a new-rule execution | An execution recorded with `branch` and `branchNaming: 2` starts a new run. The `load-meta` result carries `branchNaming`. Unit branches are built by the new rule. | `v2-orchestrator` |
| Cleanup of a new-rule execution | The record returned by the cleanup claim carries `branchNaming`, and the sender sends the naming-rule argument. This is the carrier on both paths, the end of a run and the action `cleanup-branches`. The test runs against the real store harness, not a mocked claim. | `process-store`, `v2-orchestrator` |
| The step fails after its retries | The intent is `FAILED` with a failure reason and the event `v2.execution.failed`. A new start resolves the name. | `v2-orchestrator` |
| Cancel while the step runs | The intent is `CANCELLED`. The step creates no branch on the remote, and the cleanup deletes none. | `v2-orchestrator`, `intents-api` |
| Second platform start while the step runs | Exactly one name is recorded, and the surviving run uses it. | `v2-orchestrator`, `process-store` |
| Native resume while the step runs | The start is refused with 409. | `intents-api`, `v2-orchestrator` |
| Attachment reference of another intent | A request with a reference whose key is not under the committed prefix of its intent: the reference is refused and the object is not read. | `branch-type-classifier` |
| One alias resolution | A test of the `model-aliases` function for the built-in target and for each override form: a bare `anthropic.` id, a prefixed profile id, a `global.` id, a profile ARN, a slash form, a non-Anthropic id. | `model-aliases` |
| Model permission | A Terraform test of the policy statements built from a result, and of the case without a result (no model permission). | `model-aliases`, `branch-type-classifier` (Terraform supporting change) |
| Listing per provider | One listing test per provider for the new prefix; Azure DevOps has none today (FR8.2). | `source-control` |
| Packaging | Each of the four Lambda packages contains `branch-naming`. | `branch-naming` |

Why the first two exist although nothing in the code needs to change for them:

- Today `load-meta` returns the whole record, and the cleanup claim returns the whole updated record. Both therefore carry `branchNaming` without a code change.
- A later change that returns only selected attributes from either place would drop it, and nothing would fail. The two tests make such a change fail.
- The cleanup at the end of a run does not read the `load-meta` result. So the first test says nothing about cleanup; the second test guards cleanup on both paths.

## External Dependencies

| Dependency | Used by | For |
| ---------- | ------- | --- |
| Amazon Bedrock, the model behind the `haiku` alias, called in the configured Bedrock region through the inference profile the alias resolves to | `branch-type-classifier` | One model call per new intent. This is the model destination of NFR3 and FR9.4; see the statement below. |
| Attachment storage (the bucket and the prefix `intent-attachments/committed/`) | `branch-type-classifier` | Reading the files of the intent by key and version, only under the prefix of that intent. |
| GitHub, GitLab, Bitbucket, Azure DevOps, CodeCommit | `source-control` | `branch-head` for the uniqueness check; listing by prefix and deletion for cleanup. Adapters unchanged. |
| Execution table | `process-store` | Listing the recorded branches of a space; the conditional write. |

**Where intent content goes (the statement for NFR3 and FR9.4).** Confirmed by the human at the summary checkpoint of this stage.

- The title, the description, the scope, the file names and the readable attachment content of a new intent are sent to Amazon Bedrock, to the model behind the `haiku` alias.
- The call goes through the inference profile the alias resolves to. The request is sent to the configured Bedrock region.
- It can be processed in **any destination region AWS defines for that profile from the configured Bedrock region**. It is not bound to one region, and not to "the regions of the geo":
  - the destination list depends on the profile and on the source region; AWS says not to rely on the prefix alone;
  - it can lie outside the geography of the source region (the `us.` profile called from `ca-central-1` routes to US regions);
  - it can include opt-in regions that are not enabled in the account;
  - for a `global.` profile it is every commercial region.
- An organisation policy that blocks one of the destination regions makes the call fail. The type then comes from the fallback.
- The classifier always calls Amazon Bedrock directly, with its own role. This is also true for an installation that sends the inference of its agents through a Bedrock gateway or with keys: the classifier does not use the gateway or a key. In such an installation the call succeeds only when the account itself has access to the model; otherwise the type comes from the fallback.
- Earlier wordings of this artifact, "this model in this region" and "any region of that geo", were wrong and are withdrawn.

**What the built-in `haiku` target gives per geo.** Checked against the AWS model card of Claude Haiku 4.5 on 2026-12-21.

| Prefix the function can produce | Bedrock regions | Profile for Haiku 4.5 | Result with the built-in target |
| ------------------------------- | --------------- | --------------------- | ------------------------------- |
| `us` | every region that starts with neither `eu-` nor `ap-` | `us.anthropic.claude-haiku-4-5-20251001-v1:0` exists | Works once the table entry has the documented id form. Whether every such source region may call the `us.` profile was not checked. |
| `eu` | regions that start with `eu-` | `eu.anthropic.claude-haiku-4-5-20251001-v1:0` exists | Works once the table entry has the documented id form. |
| `apac` | regions that start with `ap-` | No `apac.` profile exists. The documented ones are `au.`, `jp.`, `in.` and `global.` | The call fails; the type comes from the fallback. The operator sets `bedrock_model_aliases.haiku` to an existing profile. |

- **Id form.** Every documented Haiku 4.5 id ends in `-v1:0`. The table entry of today, `anthropic.claude-haiku-4-5-20251001`, does not. The entry is corrected to the documented id. The model resource of the permission must name the model id exactly, so a permission derived from the short form would not match.
- The correction reaches the agent runtime, because there is one table. For calls that go directly to Amazon Bedrock: if the short form works today, the documented form works too. The pricing lookup already removes `-v1:0`.
- For an installation that sends agent inference through a gateway and has set no `haiku` override, the gateway receives a different model id after the upgrade. Whether a gateway serves it depends on that gateway. The upgrade notes tell the operator to check.
- The page `docs/using-the-platform/bedrock-gateway.md` prints the built-in table with the short id today; it is corrected with the table.
- The prefix function is not changed: it also serves `opus` and `sonnet`, which were not checked.

**Verified from documentation, and still not verified.**

- Verified from the AWS documentation: how Amazon Bedrock authorizes a call through a system-defined cross-region profile (the profile, and the model in each destination region, limited by `bedrock:InferenceProfileArn`), and the extra regionless model resource for `global.` profiles.
- Verified from the GitHub documentation: deleting a branch closes its open pull requests.
- Not verified: the same behaviour on GitLab, Bitbucket, Azure DevOps and CodeCommit.
- Not verified: whether Amazon Bedrock accepts the short Haiku id. No real model call is possible in this environment.
- Not verified: PDF document input for Haiku 4.5. The model card page lists text and image input. If the model rejects a document, the classifier answers `rejected` and the type comes from the fallback.
- Not traced: what the platform run does after a cancel that arrived during workspace initialization. Existing behaviour, not changed by this feature.
- Today the installation defines no model permission of its own in Terraform at all, so there is no existing pattern to copy.

## How runs in progress replay unchanged

- `load-meta` stays the first durable step. Its result gains the marker `branchResolutionVersion: 1`, the same way it already carries `completionPolicyVersion`, `unusedBranchCleanup` and others.
- The step (`resolve-branch` on the platform engine, `native-resolve-branch` on the native loop) is entered only when the checkpointed `load-meta` result holds the marker, holds no branch, and has status `CREATED`. The three values come from the checkpoint, so every replay decides the same.
- For a run that enters it, the step is one new operation between two existing ones: after the workspace event and before workspace initialization (platform), after the workspace event and before the prepare job (native).
- A run that began before the upgrade has a `load-meta` checkpoint without the marker. It never enters the step. Its durable operations keep their names and their order.
- Its checkpointed meta has no `branchNaming`, so its unit branches are built by the old rule. Its record has no `branchNaming` either, so its cleanup uses the old family.
- A new run of an old intent (restart, rewind, repair, delivery retry) has the marker but has a branch. The step is skipped. No `branchNaming` on the record means the old rule.
- A new run of a new intent that already has its name skips the step: no second classification, the same name. Its `load-meta` result carries `branchNaming: 2` from the record, so it keeps the new rule.
- Inside a new run, the step result is checkpointed. A replay returns the stored result and does not classify again.
- No existing step is renamed, removed or reordered.

## Rationale

**Why 8 components and not 14.**

- The earlier list named every touched file, the wiring and the documentation as a component. That made the design look larger than it is and hid which parts are new.
- Two things are new because no owner exists for them: the naming rule in one place (`branch-naming`, FR8.6), and the classifier, which the human chose to be a Lambda of its own.
- Everything else is an extension of the component that owns the responsibility today. The step belongs to the orchestrator; the family rule belongs to the source control service; the alias table goes into the shared file that already owns the prefix function.

**Why these boundaries.**

- `branch-naming` is one module because `requirements` FR8.6 asks for one copy of the rule, and because the code quality assessment found the rule spread over the intents service, the orchestrator and the cleanup, each with its own string. It is pure, so its tests need no service and no container (NFR8).
- The step is part of the orchestrator and not in `lambda/shared`, because only the orchestrator uses it. It is one function called by both engines, so there is no second copy.
- The step runs after the run claim so that a failure ends in the existing failure path, the existing workspace event covers the waiting time, and a second start, a native resume and a cancel behave as they do today during workspace initialization.
- The classifier is a Lambda of its own so that the permission to call the model, and the path of intent content to the model, sit in one small component with no other permissions (NFR3). It needs no database because the orchestrator already holds the material of the intent in its checkpointed meta.
- The alias resolution is extracted because a second workspace now needs the table and a workspace may not import another workspace (NFR8). It also answers the permission question, so that the classifier at run time and Terraform at plan time cannot disagree about the target. It goes into the existing shared file `bedrock-models.js`, beside the model discovery, because that file already owns the prefix function and already is free of the AWS SDK; a second shared file for the same subject would split one small topic.
- The cleanup stays two existing files in two Lambdas with one operation between them. The sender, in the orchestrator, knows the execution and not the repositories. The family rule, in the source control service, knows one repository and not the execution. The naming rule crosses that boundary as an argument, never as a guess from the name.
- The provider adapters are left alone. Their listing function takes any prefix, so the new unit pattern needs no adapter change. The adapter function for the retired v1 task branches is not part of this feature.

**Alternatives rejected.**

| Alternative | Why not |
| ----------- | ------- |
| Classify inside the start request (the earlier design, and FR2.1 as written) | Rejected by the human at the first summary checkpoint: the classification does not need to finish before the 202. It also put up to 25 seconds of work under the 29-second limit of the API gateway. |
| A dedicated API route for the classification | Dropped by the human. Without it there is no new authorization surface and no type value that passes through the browser. |
| Run the step before the run claim, directly after `load-meta` and ahead of the platform/native split (the placement of the previous revision) | Found by the third review. A failure had no end state: the intent stayed `CREATED` with no reason and no event. The first timeline event came only after the classification. The time without a run claim grew from milliseconds to seconds. |
| A new timeline event for the classification | The existing workspace event already precedes the step. A new event type would be one more thing for the web application to know, for no gain. |
| A component per touched file (the list of 14) | Counts wiring, documentation and existing files as components. The human asked not to over-design. |
| Put the step logic in `lambda/shared` | One consumer. A shared module with one user is the over-design the human asked to avoid. |
| Let the agent runtime classify during workspace set-up | The name is needed before the first Git operation; the runtime's first action is a Git operation. It would also give the model call the wide permissions of the runtime. |
| Let the classifier load the execution itself | Needs database permissions and an own authorization rule in a component that otherwise has neither. The orchestrator already has the data. |
| Let the sender compute the family and send a list of branch names | The sender cannot list a repository; listing needs the provider credential, which only the source control service holds. |
| Let the source control service read the execution to learn the rule | Gives it a database dependency it does not have today, for one number that fits in the request. |
| A model permission for one model in one region | Does not match a cross-region profile. A refused call would end in the fallback for every intent, without any error. |
| Terraform derives the permission target itself, from the built-in target, the override and the prefix | A second copy of the alias resolution in a second language. "One alias table" would not be true. |
| One data file read by JS and by Terraform | Removes the second table but leaves the prefix rule and the override rule in two languages. |
| Keep the Terraform copy and pin it with a test | Two copies stay, and the test needs Terraform evaluated from a Node test. Removing the copy is less to maintain. |
| A table of destination regions per geo in Terraform | AWS states that destinations depend on the profile and the source region and that the prefix alone does not determine them. A table would be wrong for some source regions and would age. |
| Fail the plan for an override that cannot be derived | `bedrock_model_aliases.haiku` is set for the agents. The operator has no setting for the classifier alone (FR2.2), so a failing plan would block the deploy over a value that is valid for its first purpose. |
| Change the region-prefix function for `ap-` regions | It also decides the `opus` and `sonnet` targets of the agents, which were not checked. Outside this feature. |
| Refactor the five provider adapters to share one listing helper | Not needed for this feature and outside "what makes sense". |

**What stays as it is, and is stated as a limit.**

- During a deploy, if the new intents service is live before the new orchestrator, an intent created and started in that window reaches an orchestrator without the step and has no branch. Accepted by the human: one PR, no roll-out code.
- During a deploy, if the new orchestrator is live before the new source control service, the cleanup of a new-rule execution can delete an unused intent branch, leave its unit branches, and so close open unit pull requests that target it. Described above. Same acceptance.
- Both windows last until the Terraform apply completes; a failed apply keeps them open. The upgrade notes tell the operator to start no intents until the apply has succeeded.
- In a Bedrock region that starts with `ap-`, the built-in `haiku` target names no existing profile. Until the operator sets the alias, every intent there takes the type of its scope.
- With a `haiku` override the deploy cannot derive, the classifier has no model permission and every intent takes the type of its scope. The log reason is `denied`.
- Two intents with the same title that start at the same moment can both find the name free. The create-time check of today has the same weakness.
- The uniqueness check reads at most 1000 executions of a space, as today.
- Provider limits on the length of a branch name are not verified from provider documentation (OQ8). Generated names stay under 200 characters; the longest possible unit branch is about 160.
- A unit whose name is not already a valid slug can get a different branch if a later re-plan adds or removes a sibling with the same slug.
- The step can fail on a database error, on a refused listing of executions, or when its write fails and the second read still shows no branch. The durable runtime retries it. When the retries are used up, the run ends as `FAILED` through the existing failure path, and the intent is started again.
- A second start of a platform intent while the step runs can classify twice. One name is recorded.
- Walking skeleton: the scope says on, `team-practices` records the answer of the team as no. Not decided here.
