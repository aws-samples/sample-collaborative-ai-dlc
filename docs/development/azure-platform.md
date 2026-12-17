# Azure platform adapters

!!! warning "Implementation in progress: not a full Azure deployment"

    The repository contains working, locally tested adapter foundations.
    The complete application has **not** been ported or cloud-qualified.
    Azure workflow execution remains disabled. Missing routes and operations
    return explicit errors; they do not call AWS or return synthetic success.

AWS remains the default deployment. The existing local Copilot workflow and
collaboration preview retain their own private configuration, histories and
DynamoDB/Gremlin stores. They are not replaced by the PostgreSQL test profile.

## Independent provider choices

The platform provider (`aws`, `azure`, or the PostgreSQL `local` contract-test
profile) is separate from the coding agent and Git provider. Azure Repos and
Azure Boards are integrations, not Azure hosting adapters.

`lambda/shared/platform/index.js` loads only the selected provider. Callers
declare required capabilities; an unavailable capability fails rather than
selecting another cloud or credential. The Azure HTTP host reports
`release: foundation`, `executionEnabled: false` and `cloudQualified: false`.

New execution records capture a versioned `platform` binding. Older records
without it retain the legacy AWS interpretation. Existing AWS runtime-target
resolution refuses Azure/local bindings and unknown workflow-host versions;
it cannot turn a missing Azure target into an AWS runtime invocation.
The existing AWS durable host and its step names/order remain in place.

## Implemented boundaries

| Boundary                | Implemented code                                                                                                                                                                            | Current limit                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Composition and binding | Lazy provider loading, capability checks, immutable creation-time bindings, legacy AWS interpretation                                                                                       | Capabilities describe implemented contracts, not full feature parity                                                  |
| Execution persistence   | PostgreSQL execution/stage rows, ownership fences, human answers with outbox signals, outputs, metrics, receipts, conversation-state resume and unit scheduling records                     | Not every existing process-store operation has been ported                                                            |
| Worker data access      | Shared signed store/graph/catalog contracts, AWS compatibility exports, bounded HTTP transport, scoped knowledge/library reads and fenced stage/file/influence writes                       | Remaining graph operations, blob/realtime namespaces, worker bootstrap and deployment routing remain to be integrated |
| Membership              | Signed-in directory, audited member/role/removal APIs, discoverable spaces, owner-decided access requests, last-owner/deletion fences and persisted stage-role policy                       | Live tenant directory and outbound notifications remain unported                                                      |
| User administration     | Existing administrator directory/membership-preview routes, resumable application-access retirement, consent/claim fences and historical tombstones                                         | Entra identity creation/deletion and app-role assignment remain externally managed; managed disconnect is unqualified |
| Knowledge               | Canonical artifact history/edits, deterministic projections/coverage, project corpus, stored discussions/decisions/delivery, revision-pinned file traceability and recorded input influence | Runtime derivation/enrichment, remaining graph mutations, worker integration and Quorum edits remain unported         |
| Stored history          | Existing detail, transcript, audit and composer-history contracts; shared DTO allowlists, captured completion/delivery evidence and session-scoped UI caches                                | Native workspace export and live Git/tracker status refresh remain unported; execution controls stay disabled         |
| Catalog                 | Shared validators/DTOs/resolver; administrator-only block/workflow and release-backed rule authoring, immutable publication and pins, versioned reads and release-aware previews            | Execution-integrated selection remains unported                                                                       |
| Release registry        | Reviewed-bundle local publication, release registration, shared fidelity gates, versioned support/channel decisions, closure upgrades and immutable contents                                | Upstream import orchestration, hosted publication and new-intent auto-pinning remain unimplemented                    |
| Blobs                   | Immutable scoped references, checksum/ETag checks, bounded authenticated discussion uploads/downloads, message claims and abandoned-file cleanup                                            | Intent/gate uploads, event processing and full object retention lifecycle remain unported                             |
| Identity                | Explicit single-tenant Entra API access-token validation and production-dashboard MSAL facade                                                                                               | No real Entra tenant or browser sign-in has been exercised                                                            |
| Copilot authorization   | Per-user OAuth consent/state/PKCE, pinned secret references, revisioned bindings, revocation, consent HTTP routes, opt-in account settings and invocation-local credential sessions         | Not registered as a production agent; hosted runner integration and real OAuth/entitlement validation are unfinished  |
| Signing and retirement  | Version-pinned Key Vault ES256 signing adapter and PostgreSQL grant/conditional execution retirement                                                                                        | Cloud Key Vault behavior and complete broker integration remain unqualified                                           |
| Collaboration storage   | Production Yjs protocol with PostgreSQL leases, Blob checkpoints, application-user tokens, draft/discussion/artifact editing and local two-identity restart/revocation exercises            | Gate/answer documents remain read-only until their canonical answer and durable-signal paths are ported               |
| Realtime                | Receive-only Web PubSub negotiation, opt-in browser transport, persisted application-event refresh hints and leased retry delivery                                                          | Managed service delivery, deployed reconnect/revocation and routing are not cloud-qualified                           |
| Infrastructure          | Separate private PostgreSQL/Blob/Key Vault/ACR foundation, service identities, telemetry resources and Terraform lockfile                                                                   | No Functions, Yjs, dynamic-session, gateway or full web-delivery rollout is enabled                                   |

The production dashboard is still the only full application UI. The existing
local control panel and collaboration demonstration stay development-only.
No preview participants or mocked authentication contexts are installed into
the production application.

## Application and collaboration paths

The Azure API now serves the existing space list/create/read/settings,
business-draft create/read/edit, intent-list pagination, artifact read/history, and discussion
contracts. Draft edits compare the current revision atomically; a draft never
resolves a runtime or starts work. Discussions retain scoped anchors, append
idempotency, per-user unread cursors, owner-only redaction and changed-message
pagination. Membership and deletion checks run inside mutation transactions.
Platform administration does not bypass space membership.
Space creation and its initial Owner/audit now commit together. A retirement
racing a new space either observes that Owner and refuses retirement, or prevents
the entire creation; it cannot leave a committed ownerless project.

Repository list/add/remove routes configure metadata only: they do not connect
to a Git provider, detect a stack or start work. Primary-repository changes and
concurrent additions are reconciled in the project transaction. Existing run
repository snapshots are not rewritten when a project's configuration changes.

The catalog API serves actual stored block bodies/scripts, immutable workflow
versions and the existing deterministic compiled/plan/grid previews. A valid
preview describes workflow semantics, **not** enabled hosted execution.
Existing-intent previews authorize their space and use captured workflow,
library and release pins; contradictory selectors fail rather than retarget
the intent. Explicit registered-release selectors are supported for read-only
previews; they do not configure or start an execution.
Ordinary block and workflow reads advertise `authoringSupported: true`; writes
require the normalized platform-administrator role, not space ownership.
SYSTEM definitions remain read-only. Missing capability fields retain the
existing AWS behavior.

Bulk catalog reads refuse more than 5,000 records or 20 MiB of record data per
ownership namespace before transferring the record bodies out of PostgreSQL.
Stored content references are checksum-verified; a missing or changed body
does not become an empty successful response.

The existing member picker can list identities that have already signed into
this application under the configured Entra issuer. This is **not** a live
tenant directory or an Entra invitation/account-status API. `enabled` describes
application availability, and `SIGNED_IN` describes the observed application
profile. Display names and email claims refresh only from validated, newer
tokens; they never select or link an account. A member-add request cannot
replace those claims with a caller-supplied email.

Space Owners can add an existing application user, change space/business
roles and exclude currently inherited SSO roles. The original member DTO and
role-combination rules are shared with AWS. Membership/audit changes retain
their transactional last-owner, deletion and revision fences. Audit reads use
bounded, scope/filter-bound continuation tokens. Owner-authorized member removal
now uses the existing DELETE route. It retains last-owner, actor/deletion and
revision fences; membership removal, stale access-request cleanup and audit
commit together. Repeating a completed removal does not create another audit.

When managed realtime is configured, removal first closes only the target
admission's project connections. A failed close leaves membership intact for
retry; a concurrent removal/re-admission cannot cause the old request to delete
the new membership. Personal Copilot consent is not a space grant and remains
available in other spaces. This provider still does not issue delegated
repository/tracker bindings; adding those bindings must extend the removal
contract rather than silently treating them as metadata.

The existing Browse spaces and access-request components now use their original
routes against PostgreSQL. Only explicitly discoverable spaces with an active
Owner are listed, exposing their name, description and Owner email contacts, not
repository/settings data. A request does not grant membership. The server obtains
the requester's email from the verified application profile; it never accepts a
caller-supplied identity or email.

Requests allow 500 characters of trimmed text and have one pending row per
person/space. Only that person can withdraw; only a current, non-deleting Owner
can list, approve or decline. Approval reuses the ordinary membership transaction:
membership, request removal and audit either all commit or all roll back.
Decline history omits the private message/email. Direct member addition settles
the request, and hiding a space clears its requests in the same transaction as
the visibility update. Concurrent request creation, withdrawal, decisions and
Owner demotion cannot bypass these fences.

Owner request lists use 50-item, space-bound pages. Complete directory reads
refuse more than 5,000 spaces, 10,000 Owner contacts or 4 MiB rather than silently
truncating. This is an application directory, not Entra tenant invitations.
Outbound chat/email notification delivery is not implemented on Azure; requests
and decisions are visible through the existing directory, Members settings and
history views. Schema migration 14 adds the persisted request records; historical
transfer preserves pending requests without turning them into memberships.

The stage-role settings route stores and audits an Owner's explicit override.
Azure's current platform default is enforced; clearing the override restores
that default. The authorization adapter uses the saved setting without
relaxing viewer, foreign-execution or historical-import fences. The existing
stage-responsibility preview and actor-access routes use the same deterministic
projection as AWS, including selected lanes, recorded/reshaped instances and
section gates. Saved intents use their pinned workflow rather than the latest
publication; imported history never advertises writable controls. These reads do not implement gate-answer mutations. Stored execution history
is available through the detail, transcript, audit and composer-history routes.

Canonical human artifact saves now use the existing content/verification and
`?editState=` autosave contracts. Revision and collaboration-epoch conflicts
are refused. Current space membership, stage policy and the role claims that
determine fallback permissions stay fenced through the database transaction.
Content history, downstream stale markers, event hints and parked-run steering
commit together; a failed outbox write rolls them all back. Verification is
metadata-only and remains possible during an active run.

Artifact Yjs rooms use the same current stage decision rules. The PostgreSQL
host checks permissions on incoming and outgoing document/presence frames,
without the AWS host's 30-second
Lambda-call cache; the AWS default is unchanged. Local tests exercise two
signed identities editing the actual `content` field, a canonical save,
server-restart recovery, active-run write refusal, replacement-epoch
rejection and passive-reader revocation. A removed reader cannot keep receiving
updates merely by staying connected without sending a frame. Permission
lookups and output queues preserve wire order and close explicitly on lookup
failure or backpressure. The AWS host's existing behavior is unchanged.
Gate/answer rooms still cannot write.

These saves return `derived: false`: they never dispatch runtime derivation
or inference. An explicit offline operator command can rebuild deterministic
projections; Quorum edits remain unimplemented. Impact responses explicitly report unavailable declared-plan
evidence; the existing edit dialog then avoids claiming the document has no
dependencies and honors fresh server-side read-only fences.

Discussion attachments use authenticated application API requests, not public
Blob links or credentials in query strings. The existing attachment UI chooses
that transport only when the server advertises it; AWS presigned POST uploads
remain unchanged. Upload reservations bind the file ID, author, MIME type,
size and checksum. Commit reconciles a lost upload acknowledgment without
overwriting bytes, and message publication atomically claims immutable file or
artifact versions. Same-named artifacts in different lanes retain their
logical identities.

The existing 5 MiB per-file, 10 MiB per-discussion/message-draft and 20-file
limits are enforced at reservation and publication. Viewers may read a file
only through a currently visible message. Redaction removes that claim;
remaining visible messages retain access to shared files. A Functions timer
retires removed and abandoned reservations with zero-byte storage fences,
so a late upload cannot recreate an orphan. This retires the current object;
prior Blob versions still follow the configured retention policy.
PNG/JPEG/WebP previews use short-lived browser object URLs, cleaned up when
closed or abandoned. SVG and other active-content types are download-only
on this application transport. Local tests exercise the Functions SDK HTTP
request/response boundary at the exact file-size limit; managed gateway and
Functions-host behavior still need deployment qualification.

These are real storage-backed operations, not an alternative dashboard or
synthetic data. They are still a subset: execution configuration/actions,
other knowledge domains, runtime artifact derivation, intent/gate uploads,
full tenant administration, provider delivery and managed environments are not
advertised as implemented. Unsupported operations fail explicitly.

`lambda/yjs-server/server-azure.js` is a separate entry point for the existing
collaboration service. It requires `AZURE_YJS_CLIENT_ID`, `YJS_INSTANCE_ID`,
`YJS_ADVERTISE_ADDRESS`, `YJS_BIND_HOST` and `YJS_CLUSTER_ENABLED=true`, in
addition to the explicit platform/database/Entra settings. The advertised
address must be a trusted private IPv4 WebSocket endpoint; public origin
routing and peer-network isolation still require deployment qualification.

The API and Yjs host require the same explicitly version-pinned document-token
secret: `AZURE_KEY_VAULT_URL`, `YJS_TOKEN_SECRET_NAME` and
`YJS_TOKEN_SECRET_VERSION`. It is not a Copilot credential or repository token.
Entra subjects map to stable application users before tokens or document
permissions are evaluated. A scope token cannot authorize another principal.
The local integration exercise uses independently signed test identities,
PostgreSQL and Azurite; it is **not** a real Entra browser sign-in test.

Application events remain separate from document synchronization. Set
`VITE_REALTIME_PROVIDER=azure-web-pubsub` to opt into the managed application
transport; AWS remains the default. Configure `AZURE_WEB_PUBSUB_ENDPOINT` and
`AZURE_WEB_PUBSUB_HUB` on the API. Only intent-scoped managed channels are
implemented. Browsers negotiate through the authenticated application API and
receive no client publish/join permissions; writes remain REST operations.
Connections join opaque per-intent/per-admission groups plus a project-admission
retirement group. Publication resolves current, non-deleting members and fans
out with bounded concurrency. A reused old managed token reaches only an old
group after removal, even if the socket reconnects; re-admission gets a new
generation. Ordinary role changes preserve the generation and authorized reads.
The audience is bounded to 5,000 members; managed fan-out capacity and cost
still need qualification.

Migration 18 marks this revocation contract. Stop older API/event publishers
before migration, deploy token issuers and publishers together, and reconnect
clients: old intent-wide groups are no longer delivery targets. Historical
imports regenerate live admission generations while preserving original audit
records, so source routing authority is not restored on the target.
The Functions timer drains persisted event hints without starting agents.
Failed publication remains pending and is reported; retries can deliver the
same event ID more than once. Message hints fetch current authorized REST
state rather than retaining pre-redaction message text in the outbox.

## Application-account retirement

The existing User Management card uses `/admin/users` and its space-preview and
DELETE routes. The directory contains application users observed at verified
sign-in, not a live Microsoft Graph directory. Platform-role badges are the last
verified claim snapshot, not an authorization source. Actual requests still
require the validated token's platform-administrator role. Entra role assignment
is deliberately unavailable from this UI/API.

For Entra, the confirmation explicitly removes **application access**, not the
upstream workforce identity. The route key and supplied application user ID must
match within the configured issuer. Self-retirement and removing the last active
Owner of any space are refused before cleanup. Authored artifacts and audit
history stay intact.

Retirement uses a persisted checking/removing/deleted operation. The target-user
fence blocks sign-in, new memberships, consent and role-claim writes. Scoped
membership removals retain their ordinary owner/revision checks; cleanup cannot
be cancelled after activation. A failed managed disconnect leaves a visible,
disabled pending account and returns `USER_RETIREMENT_PENDING`. Retrying the same
DELETE resumes cleanup; it does not require re-enabling the account or repeating
completed membership/audit writes. Interrupted older checking records are
revalidated before activation.

Completion clears pending access requests, observed role claims and profile
display fields, and revokes the application's Copilot binding while removing
its secret reference. This prevents new credential leases; it does **not**
delete the Entra account, revoke GitHub's OAuth grant or purge retained Key Vault
secret versions. Hosted worker shutdown and managed secret-retention behavior
remain part of the deferred runtime/operations qualification.

An issuer/subject tombstone remains so signing in again cannot recreate the
same application account. Historical transfer retains completed tombstones and
their audit references under explicit identity mapping; pending retirements
block export. Source permissions and live credential bindings are not restored.

Migration 19 records this lifecycle contract. Stop older administration writers
before migrating and replacing them: an older host must not cancel an activated
operation. Local checks exercise failed/retried cleanup, late consent/claim
writes, concurrent Owner retirements, space-creation races and tombstone import.
No real identity or credential was changed.

## Identity configuration

The first Azure identity profile is **one workforce Entra tenant, including
invited guests**. Guests still receive tokens from that configured resource
tenant. `common`, arbitrary tenant issuers and External ID are not accepted.

The backend checks signature, issuer, tenant, API audience, expiry, token
version and the configured delegated API scope. Microsoft Graph tokens and
ID tokens are not accepted as API credentials. `(issuer, subject)` maps to a
stable application ID; email does not link accounts. Platform administration
does not imply membership in a private space.

The frontend keeps Cognito unless `VITE_AUTH_PROVIDER=entra` is explicitly
selected. Entra also requires:

```text
VITE_ENTRA_TENANT_ID
VITE_ENTRA_CLIENT_ID
VITE_ENTRA_API_SCOPE
VITE_API_BASE_URL
VITE_APP_ORIGIN
```

The MSAL facade uses the API access token for API/realtime authentication,
not its ID token. It obtains the application user from `/auth/me`; the browser
does not calculate application identity or trusted groups from display fields.
Password and profile management remain with the organization.

`lambda/azure-api/config.js` documents the backend's required settings.
It requires explicit managed identity, verified PostgreSQL TLS, Entra
audience/scope and pinned workflow/runtime profile values. It does not use
developer Azure CLI credentials or `DefaultAzureCredential`.

## Per-user Copilot consent

Application Entra sign-in, Copilot entitlement and Git repository credentials
are separate. Each user must authorize an application-owned GitHub OAuth
client for Copilot. The implementation does not copy `copilot-home`, call
`gh auth`, use repository OAuth tokens or select a global/shared credential.

Consent state is single-use, short-lived and bound to the application user.
PKCE verifiers and access tokens live behind versioned secret-store
references, not in PostgreSQL or browser responses. A connection revision
captured by a run cannot silently change accounts. Revoked, missing, expired
or mismatched bindings require reconnecting that user's account.

An explicitly reauthorized token for the same GitHub user and OAuth client
can rotate without changing the captured binding. The binding generation is
separate from the connection record's optimistic concurrency revision.
Disconnecting or changing the GitHub identity/client invalidates the old
binding; later consent does not resurrect it.

The lease interface reuses the existing invocation credential-session
boundary. Each invocation receives a fresh private CLI home and an explicit
Copilot token; inherited GitHub/AWS/Azure credentials are not copied.
This is credential isolation, **not proof of a hosted sandbox**.

Rotating OAuth refresh is not implemented. Expiry or an ambiguous exchange
requires fresh consent. Removing an application binding prevents future
redemption; it is not a claim that the upstream GitHub authorization was
deleted or that an already issued token was instantly revoked. Hosted
cancellation, callback authorization and token lifetime behavior still
require integration and acceptance.

The separate `lambda/azure-broker` entrypoint serves self-scoped status,
authorize, callback and disconnect operations under `/api/agent-auth/copilot`.
It does not expose credential redemption to the browser. Its managed identity
is distinct from the API identity and needs the approved private Key Vault
and database access. Requests cannot select another application user.

After the broker is configured and its routes are correctly routed through
the application origin, `VITE_COPILOT_CONSENT_ENABLED=true` enables its card
in the existing account settings and the protected
`/auth/copilot/callback` page. This flag defaults off and does not enable a
coding CLI or change the AWS account settings. The callback removes its
query parameters and exchanges the single-use code only once under React
StrictMode. A successful OAuth connection alone does not prove Copilot
entitlement or hosted execution readiness.

## Local validation

Install the repository's declared dependencies and keep a local Docker daemon
available. No Azure subscription, AWS account, Copilot sign-in or model call
is needed for these commands:

```bash
npm run test:platform
npm run test:azure-infra
npm --workspace azure-api run build
npm --workspace azure-broker run build
npm --prefix lambda/yjs-server run build:azure
npm --prefix frontend test -- src/services/auth.test.ts src/services/auth-entra.test.ts
npm --prefix frontend run build
```

The platform suite starts uniquely named, disposable PostgreSQL, DynamoDB
Local and Azurite containers, published only on `127.0.0.1`. It never uses
the local UI's persistent containers or volumes. Azurite skips its service
API-version check; these tests establish local storage semantics, not Azure
service-version compatibility.

The HTTP engine-data contract is also exercised through a real loopback
HTTP listener and the existing remote process-store and graph facades.
`createEngineDataHttp` retains `createEngineStoreHttp` as a compatibility
export; supplying the PostgreSQL knowledge repository enables its graph
namespace, and supplying the stored library enables its catalog namespace.
The client does not retry ambiguous writes or follow redirects.
The endpoint requires trusted grant keys and live retirement checks.

Supported graph reads are `getIntentGraph`, `lookupArtifacts`,
`getArtifactContent`, `getArtifactForEdit`, `getArtifactToc`, `getItems`,
`getCoverage`, `getTeamKnowledge`, `getLearningRules`, `readProjectCliConfig`,
`fetchDownstreamClosure`, `readCurrentArtifactHeadHashes` and `inspect`. These reuse
canonical head selection, typed projections and the AWS wire contracts.
Logical keys disambiguate repeated authored IDs across stages/lanes.
Compact artifact listings report UTF-8 content bytes without loading bodies;
head-hash reads do not create checkpoints. Graph responses are bounded at
5 MiB and fail explicitly rather than returning partial successful results.

`ingestCodeFiles`, `linkSteeringInfluences` and stage-owned
`archiveArtifactsForStages` are the enabled graph mutations in this endpoint.
Each requires a stage grant with signed run and callback
ownership, derives the stage/lane from that grant and the captured workflow pin,
and rechecks ownership
in the same SQL transaction as the write. Cancellation, run replacement and
stage-attempt replacement after gateway authorization still reject the write.
Steering must already have been consumed by that stage, and links target only
its current artifact revisions; retries preserve immutable input evidence.
Loop-back archival also rechecks the answered gate under the SQL owner lock.
Only the returning stage and the gate's stage may be archived.
Both must belong to the signed lane and section (or both be unlaned);
cross-lane and cross-section loop-backs are not enabled on this provider.
Immutable generation references and relationship snapshots are captured before any
supersession; artifact and file retirement commit together without touching
sibling stages. Aggregate archive snapshots are capped at 32 MiB, including
metadata, before any write. The archive operation does not resume or rerun a
stage; controller-wide rewind and hosted loop-back execution remain unimplemented.
Execution-wide grants cannot invent a stage owner, and stage writes must name
the intent's execution. Other graph operations return `operation_unavailable`.

The catalog namespace reuses `loadLibrary`, `listMergedBlocks`,
`listReleaseBlocks`, `loadBlockBody`, `loadBlockScript`, `loadConductor` and
`loadScriptClosure` from the existing methodology loader/resolver. Only the
SYSTEM/default library and approved logical object keys are accessible, including
references recovered from stored workflows and manifests. PostgreSQL/Blob
reads enforce their existing integrity, immutability and scope checks; no SDK
query interface is exposed.
As on AWS, catalog reads accept a verified engine grant before execution META
exists, so draft composition can resolve methodology. Discussion grants cannot
use this namespace, and retirement is checked on every call. A release pin
never falls back to mutable SYSTEM content; missing or altered closures and
unpromoted forks fail. Reads do not publish, register, promote, select channels
or execute returned scripts. Catalog responses also enforce the 5 MiB bound.

Worker blob/realtime namespaces remain unavailable.
This is a locally exercised endpoint factory, not a deployed worker route or
permission to dispatch hosted execution.

Discussion grants additionally support `readDiscussionContext` when the
production discussion repository is supplied. The shared context assembler
preserves explicit selections, canonical `(createdAt, id)` ordering, redaction
and immutable artifact references. It does not replace a referenced version
with the latest artifact; newer-version availability remains explicit.
Question anchors use the committed answer for the recorded question index,
without exposing run/callback authority.

Selection is bounded to 100 messages plus the newest 40 unselected messages.
Stored message reads are capped at 16 MiB before transferring their bodies;
the newest 15 question records are capped at 4 MiB before projection.
Prompt text retains the existing 2,000-character message and 12,288-character
anchor/reference excerpts, with at most 20 deduplicated artifact references.
Oversized stored context fails instead of pretending to be complete.
This read neither creates an assist request nor runs inference or completes an
assistant message; those dispatch and completion paths remain unavailable.

Tests exercise both AWS and PostgreSQL contracts where applicable:
run/callback ownership, answer races, output ordering, usage idempotency,
repair claims, unit-plan fences and membership/audit behavior. Additional
tests cover signed engine-data scope checks, cancellation between
authorization and mutation, artifact versions, Blob integrity, consent
replay/refusal and collaboration ownership/checkpoint recovery.

SQL migrations are ordered and checksum-verified. Startup only verifies the
expected history; it never applies a migration automatically. The original
schema is retained as migration 1, followed by separate catalog, discussion,
history-receipt, role-claim, artifact-identity, discussion-file, identity-profile
and space-stage-policy migrations through version 9. Packaging includes each
reviewed migration alongside the service.

`test:azure-infra` copies a fixed set of files into a disposable directory,
substitutes a local Terraform backend there and runs a mocked foundation
plan. It does not initialize remote state or provision resources.
`package-azure.mjs` checks the Azure API bundle for unexpected AWS/Gremlin
dependencies and includes the SQL schema and Cedar policy files.
The AWS Yjs image retains its original entry point and now includes the
extracted shared policy modules. Internal workspaces remain private and
unversioned; Azure hosts reference their local workspace by path rather than
attempting to resolve an unpublished package from a registry. Release checks
ignore retained local run artifacts without modifying their worktrees or history.

The original deterministic backend suites can still use the loopback-only
setup in `vitest.copilot-proof.config.js`; that setup name does not mean
those tests make Copilot calls. This test configuration keeps INFO logging
enabled for the repository's log assertions; the isolated interactive local
Copilot runner retains its WARN default.

## Offline historical transfer

The versioned `aidlc-postgres-history` format transfers the **currently
implemented PostgreSQL datasets**, canonical artifact text/version rows,
catalog objects, Yjs checkpoints and immutable discussion files/reference claims.
It is not a DynamoDB/Neptune exporter,
a complete AWS-to-Azure migration, a runtime-workspace transfer, or a
replacement for operational database backups.

The offline commands accept only explicitly configured loopback PostgreSQL
and Azurite endpoints. Set `HISTORY_DATABASE_URL`; when object references
exist, also set `HISTORY_BLOB_CONNECTION` with an explicit loopback
`BlobEndpoint` and `HISTORY_BLOB_CONTAINER`. The container must already exist.
They never discover cloud credentials or use the local Copilot UI's stores.

```bash
npm run platform:migrate
npm run platform:migrate -- --apply
npm run platform:history -- --operation export --file /private/path/history.json
npm run platform:history -- --file /private/path/history.json
npm run platform:history -- --operation import --file /private/path/history.json \
  --identities /private/path/identities.json --issuer https://your-verified-issuer.example
```

Migration without `--apply` verifies the schema; import without `--apply`
previews the transfer. An applied import additionally requires `--apply` and
an empty target deployment. Export creates a new owner-readable/writable
file and refuses to overwrite an existing one. Protect that file: authored
documents and identity/history data are retained verbatim and still require
operator review for sensitive content.

The identity file maps **every source application user ID** to an explicit
target `{ "issuer": "...", "subject": "..." }`. Use the subject from a
validated target application token, not an email, display name or guessed
directory identifier. All mappings must use the selected issuer; duplicate
target identities are refused. Application IDs and their audit/provenance
references stay unchanged. Per-user Copilot consent must be repeated.
Display profiles are retained, but their source token timestamps are reset so
the first verified target sign-in can refresh its own display claims.

The format omits credential stores, OAuth requests, invocation grants,
durable/application outboxes and live collaboration members. Known
invocation-authority fields are removed from historical control records and
listed in the manifest. Release decisions and channel revisions are retained
as historical-only audit records. They never become active target selections
or custom-fork promotions; registering and approving a target release are new
administrator decisions. Clearing/recreating a channel does not erase its
revision history.
Active executions, active document writers, unfinished uploads and pending
file cleanup block export; the tooling does not stop them. Unknown database
domains or unsupported attachment references fail instead of being silently
omitted.

Import verifies checksums, compatible source migration history, scope/identity
invariants, message claims and immutable object bytes before writing. It accepts
supported older schemas without inventing missing attachment data. Records and
the import receipt commit together;
retrying the same bundle reconciles the receipt without replacing history.
Imported executions retain their source binding and receive an explicit
historical-only fence: even a matching target provider cannot resume or
mutate their execution state. This has been exercised with injected database
failure and real local PostgreSQL/Azurite.

The transfer is intentionally bounded to 100,000 records, 32 MiB of record
data and 32 MiB of blob content; the CLI reads only regular UTF-8 JSON files,
bounded to 128 MiB even if a file grows during reading. After a failed or uncertain import, uploaded
candidate objects are retained for reconciliation; deleting them blindly
could break a commit whose acknowledgment was lost. Automated orphan
reconciliation and live-cloud migration/restore rehearsal remain unfinished.

## Infrastructure and deployment gates

The Azure root is `infra/azure`, separate from the existing AWS Terraform
root and state. It uses workload-identity federation, not Azure CLI
credential fallback. Tenant, subscription, region, deployment identity,
network range, database administrator/SKU/storage, retention and ownership
tags are explicit inputs. Deployment-specific `.tfvars` and backend files
are ignored.

The foundation disables public database/storage/vault/registry access,
disables storage account keys and registry admin credentials, enables
versioning and retention, and defaults deletion protection on. The
control-plane and credential-broker identities are separate. Its EC P-256
grant-signing key stays in Key Vault: the control identity can sign with
that key, while the broker can read its public key but cannot sign. Keep
old verification-key versions trusted until their grants expire or are
retired. Key creation requires the approved deployer to run within the
private network and have the declared key-provisioning authority. Database
identity bootstrap and schema migration are explicit operator operations;
application startup only verifies the schema checksum and never migrates it.

Do not deploy this as the full platform. Before a pilot, complete the
remaining application ports and obtain approved tenant/subscription/region,
budget, private routing/egress and OAuth application configuration. In
particular, the custom-container session proof must establish that:

- Session-pool management credentials never become available inside an
  untrusted worker; a pool token can access every session in that pool.
- Worker managed-identity access is disabled, distinct from identity used
  only to pull an image.
- Workspace and conversation checkpoints survive worker destruction,
  credential rotation and restoration into a new session.
- Durable replay, early/duplicate signals, permission revocation and
  interrupted side effects preserve ownership and do not repeat work.

No live-cloud, paid-inference, deployment, migration or full-platform
acceptance is implied by the local suite.

## Remaining implementation

M0's complete semantic query/workload catalog and managed runtime/replay
qualification are unfinished. M1/M2 extraction and persistence cover a
tested subset; the Azure HTTP host supplies authenticated identity,
capabilities, space settings, saved business drafts, artifact bodies/history and
discussions with scoped file transfers.
It also serves the signed-in application directory, supported member/role
operations, stage-responsibility views, repository metadata and ordinary
catalog authoring/semantic-preview routes.
It returns `501` for unported routes. The separate consent broker supplies only its explicitly
registered personal authorization routes.

Remaining work includes remaining REST/graph migration, hosted release import/publication,
execution-integrated release selection; the separate
Azure durable workflow host and isolated production agent integration;
other canonical graph domains, intent/gate attachments, gate/answer collaboration
mutations and deployed Yjs/Web PubSub qualification; native
methodology and managed-environment qualification; complete multi-lane/Git
delivery and recovery parity; AWS extraction and full data/identity migration; backup,
resilience and capacity rehearsals; and controlled release operations.

Existing executions must remain bound to their original provider/host.
Do not import Lambda durable histories as resumable Azure jobs, copy
credentials in migration artifacts, dual-write between providers or
silently route Azure work back to AWS. Keep AWS and the user's local stores
intact while completing and qualifying the port.

## Deterministic artifact projections

PostgreSQL retains immutable sections, typed items and citation references
bound to each canonical artifact revision and content checksum. The extraction
registry, item relationship rules, coverage calculation and graph node DTOs are
shared with AWS. Projections never become authored content or scheduler state.

The existing authenticated `GET .../intents/{id}/graph` route now exposes
artifacts, typed items, promoted units, the project's persisted knowledge
and learning-rule corpus, discussion threads, questions, steering history,
recorded pull requests and committed-file traceability.
Its response declares `scope: stored-knowledge` with explicit `unavailableDomains`
and data-quality warnings. The dashboard labels these as recorded facts, not live
provider checks or enabled execution. Units come
from the persisted promoted `UNITPLAN`, not inferred artifact prose.

Item relationships are resolved from current projections at read time:
removing a reference cannot leave a stale materialized link. Superseded artifact
generations and their item rows remain history-only. Repeated artifact names
in different lanes use their logical identities; conflicting intent-wide typed
item IDs are refused instead of arbitrarily selecting a source.

A source change without a matching projection returns `DERIVATION_REQUIRED`,
not an empty item list. The dashboard removes cached derived items and shows
the error. Canonical edit impact independently resolves citations from current
Markdown, so an unprojected document still receives a stale marker when its
upstream source changes.

Projection extraction and reads are bounded to 10,000 nodes and 16 MiB.
Citation references/topology are bounded to 10,000; node IDs to 2,048 UTF-8
bytes and cited types to 512 bytes. The graph response allows 10,000 nodes,
30,000 edges and 16 MiB; over-limit results fail rather than silently truncate.
Coverage uses the complete bounded current item set, not the first item page.
These bounds are not a cloud workload or capacity qualification.

### Discussion relationships

The graph reads actual persisted thread metadata and intent/artifact references,
never discussion-message bodies, mentions or attachment bytes. It links each
thread to its owning intent, and resolves artifact topics against current logical
heads. A thread whose topic is archived, ambiguous or not yet projected remains
visible with an explicit unavailable-anchor notice; no topic edge is guessed.
Question threads retain their own question index and canonical title, including
the existing JSON-encoded question payload, and link to their scoped question
record. Showing a thread or a stored answer does not enable gate mutations.

Thread creation and status updates commit a refresh hint with the stored change.
The existing realtime subscription invalidates the graph only for the matching
intent/project, including the legacy `sprintId` event spelling. HTTP reads remain
authoritative. Historical transfer retains the same thread topology; graph reads
do not rewrite the conversation or backfill synthetic participants.
Discussion projections allow at most 5,000 threads and 4 MiB of stored metadata,
within the overall graph limits above.

### Questions and steering history

The graph projects authoritative `HUMAN#` question gates and `STEER#` course
corrections directly from their stored records. It retains recorded answers,
authors, revision links and superseded status, without consuming steering or
resuming a workflow. Non-question workflow gates are not fabricated as questions.
Each identity is qualified by its intent; another intent's identically named
question cannot receive a discussion or `REVISES` link.

Only captured revision targets produce `REVISES` edges. `INFLUENCES` is projected
from recorded, revision-pinned links, never inferred during a read. Callback IDs,
grants, draft answers and other control-plane fields are excluded from the graph
DTO. The existing graph details distinguish recorded answers and retired questions
from questions that are still pending.

The combined question/steering read is limited to 5,000 rows and 4 MiB of source
metadata, with the overall graph limits still applying. Invalid source identities
or malformed question payloads fail explicitly instead of becoming an empty graph.
Lifecycle hints and reconnect invalidate the shared graph cache; output chunks
do not. These are stored-history views, not enabled execution or gate-answer APIs.

### Recorded input influence

Owned artifact writes record the same-stage answered questions available at that
write, matching the existing AWS writer's attribution rule. Input snapshots and
the exact target artifact revision/checksum commit with the canonical content.
A retry of an unchanged write does not retrospectively attach questions answered
later. Unowned human edits and system repairs do not inherit new agent attribution.

The named `linkSteeringInfluences` operation records explicit links only for
steering consumed by the calling stage and its current outputs. Run/stage-attempt
ownership is checked in the mutation transaction. Pending steering reads are
bounded, and the existing signed store HTTP contract now supports fenced
`markSteeringConsumed` compare-and-set writes. This does not implement hosted
prompt delivery or conversation recovery.

Source snapshots are immutable and shared across their links. The graph displays
a link only while both its input snapshot and target revision match current
records; older facts remain in history with a stale-link notice where applicable.
This is recorded attribution, not a claim that an agent followed the input
correctly or that required reviews have passed. Graph relationships never drive
scheduling.

Schema migration 16 adds input snapshots and influence records. Historical
transfer validates snapshot checksums, canonical inputs, target revisions and
recording stamps. Rebuilding deterministic artifact projections does not invent
missing influence history. `knowledge.changed` is a scoped refresh hint; it does
not claim that an artifact derivation job completed or wake a workflow.

### Recorded pull requests

Final intent PRs use the same current-run and supported-legacy delivery selection
as the stored intent-detail API. A previous run's publication is not relabeled as
a later run's delivery after rewind. Ambiguous legacy references produce an
explicit graph warning rather than an arbitrary selected PR.

Section/unit PRs retain the latest stored per-repository record, including closed
and merged outcomes. Their graph nodes are saved evidence, not proof of current
provider state or eligibility to unblock another unit. The details panel labels
this distinction. Both kinds link to their owning intent; the reader never creates,
merges, inspects or refreshes a provider request.

Delivery projection reads allow 5,000 process rows and 4 MiB including execution
metadata. Source ownership, record identities and recorded HTTP(S) links are
checked before projection; credential-bearing or non-web URLs fail rather than
being exposed or replaced with invented links. Private callbacks and grants are
excluded by shared DTO allowlists. Historical transfer retains the same recorded
PR nodes without granting permission to resume delivery.

### Recorded file traceability

The named `ingestCodeFiles` repository operation uses the existing engine input
schema, file identity, path normalization and evidence-slug rules. It accepts
canonical repository-relative paths and a recorded commit reference, not file
bodies or an instruction to read a workspace. A valid current run/stage-attempt
owner is required; the stage row supplies the lane and section attribution.
The signed graph endpoint now exposes this operation with the same atomic
ownership fence. Hosted worker bootstrap and deployment routing remain
disabled and unfinished.

An observation captures exact artifact revisions and checksums for its declared
implementation references. Deterministic extraction uses the canonical source
even if its graph projection has not been built yet; no inference is run.
Later document edits do not silently attach that old commit to a new requirement.
The graph retains the file and marks outdated or originally unresolved references
explicitly. Unit links likewise bind to the promoted `UNITPLAN` snapshot rather
than deriving scheduling decisions from prose.

Each metadata observation and supersession has immutable history. A different
commit supersedes only the same repository/unit/path slot. Parallel lanes retain
independent graph identities even when they report the same commit and path;
the original shared file identity remains in the stored record. Delayed duplicates
cannot revive an old result. Rewind retires the selected stages' file metadata
in the same transaction as their artifacts; a newly owned attempt may record the
revision again. Storage and its refresh hint commit together.

Input batches allow 5,000 files, 1,000 evidence IDs per file and 4 MiB overall.
Captured metadata is bounded to 16 MiB and 30,000 evidence links per batch.
Current file reads allow 10,000 records and 16 MiB, within the overall graph cap.
Path-slot uniqueness uses a validated digest so supported UTF-8 paths do not
overflow a database index key. Missing files are not inferred as deletions from
a changed-file batch: this is recorded provenance, not a current filesystem index.

Schema migration 15 adds file heads and immutable versions. Historical transfer
validates identities, metadata hashes, current-slot uniqueness, revision closure
and referenced artifact versions without reviving imported executions. Deploy the
matching API and dashboard revision together so graph warnings and recorded-only
notices are interpreted correctly.

### Project knowledge and learning rules

The PostgreSQL repository implements the existing named `recordTeamKnowledge`,
`getTeamKnowledge`, `recordLearningRule` and `getLearningRules` operations.
Project, record kind and authored ID form the storage identity. Reads span
intents in the same project; selecting an agent also includes the shared corpus.
The existing team/project learning layers and source-provenance stamp are shared
with AWS. The graph shows bounded previews and `INFORMS` links for this current
project corpus, not evidence that a historical prompt consumed that exact revision.

Writes require a current execution-controller run fence or all three stage-worker
ownership fields. Ownership, current platform binding, source scope, canonical
head and immutable history are checked/committed in one transaction. Retry of
the current identical write is idempotent; optional expected revisions refuse
conflicting edits. Caller property bags cannot forge the trusted provenance or
human edit/verification stamp. These are internal engine contracts, not new
public human-edit endpoints or enabled agent execution.

Each entry permits 64 KiB of content, 2,000 bytes of title and 16 KiB of supplied
properties. Complete corpus reads refuse more than 5,000 records or 16 MiB;
they never silently truncate prompt context. Historical transfer retains current
entries and every revision, checks checksums and history closure, and keeps
imported executions non-resumable. This requires schema migration 13; no running
user store is migrated automatically.

### Offline index backfill

After explicitly migrating the local PostgreSQL schema, an operator can fill
missing projections for one stopped intent, including imported history:

```bash
npm run platform:history -- --operation rebuild-projections \
  --project PROJECT_ID --intent INTENT_ID
npm run platform:history -- --operation rebuild-projections \
  --project PROJECT_ID --intent INTENT_ID --apply
```

This command needs only `HISTORY_DATABASE_URL`, still restricted to loopback.
The default is a dry run. Apply uses the canonical-write lock order and commits
all missing projections together. It checks immutable source revisions and
checksums, refuses ambiguous item identities, and retains existing projections.
Retrying an uncertain result does not duplicate rows. It does not repair
corrupt source content or silently replace a conflicting immutable projection.

Rebuild accepts only `DRAFT`, `SUCCEEDED`, `FAILED` or `CANCELLED` executions.
It never stops work, mutates execution bindings, resumes imported history,
rewrites canonical artifacts, sends durable signals or invokes an agent.
Input is bounded to 10,000 artifact heads and 32 MiB of head/version records;
output to 10,000 projection nodes and 32 MiB. Refresh the graph after applying
the backfill. The local Copilot UI uses separate stores and is not a target of
this operation.

## Stored execution history

The existing intent detail route now reads actual recorded stages, gates,
answers, timeline events, steering, metrics, sensor findings, unit plans,
unit/PR states, feedback and composer/Quorum history. Shared DTO allowlists
preserve the AWS wire shapes without exposing callback authority, grants or
credential leases. `GET .../audit` and `GET .../composes` use the same stored
evidence; they do not call an agent or evaluate a new proposal.

Completion is checked against captured evidence and the pinned local catalog.
Missing historical pins or inconsistent unit evidence remain explicitly
unverified; a saved `SUCCEEDED` label is not treated as proof of integration.
Delivery links come from persisted delivery/tracker records, not a live Git
inspection. No pricing table is substituted for Azure or Copilot: usage
without known rates remains `cost.priced: false`. An explicitly captured
credit rate retains the existing estimated-cost treatment.

Transcripts are fetched separately through the existing `GET .../outputs`
contract. Initial requests can select a stage or the `intent` workspace pane;
catch-up cursors advance over all stages while retaining the existing
five-minute protection against a late chunk behind a sequence gap.
PostgreSQL pages contain at most 1,000 records, use the existing 4 MiB response
budget and refuse an individual record larger than 1 MiB. Execution metadata
reads refuse more than 10,000 records or 32 MiB. Detail, audit and composer
responses are bounded to 4 MiB; use `artifactContent=separate` to page document
bodies without substituting empty content.

Intent creation/list/update/detail responses explicitly report
`executionEnabled: false`. Imported or foreign-host records additionally
report `readOnly: true`. The existing dashboard disables execution, recovery,
gate decisions and Quorum controls, including owner-only overrides.
Ordinary current-platform draft/document collaboration remains separate;
reading history does not approve, resume or start work. The graph cache is
cleared on authenticated-session end, and the audit uses the application's
session-scoped query cache.

### Implementation versus deployment qualification

| Category                                                         | Status                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Implemented and locally exercised                                | PostgreSQL transactions, signed store/graph reads and fenced file writes, scoped application/history/catalog reads, release registry/contents/previews and decision history, discovery/access requests, canonical human artifact edits, deterministic projections/backfill, project corpus and discussion graphs, discussion transfers, Yjs storage/permissions, explicit dashboard restrictions and historical import fences |
| Implemented but still requiring real configuration/qualification | Entra/MSAL sign-in against the chosen tenant, per-user Copilot OAuth/entitlement, managed Blob/Key Vault identities and signing, Web PubSub routing/reconnect, private Yjs hosting and the separate Terraform foundation                                                                                                                                                                                                      |
| Missing implementation, not merely an unrun cloud check          | Azure Durable execution and isolated hosted-worker integration; runtime derivation/enrichment and remaining graph mutations/assist operations; other worker namespaces, hosted release import/publication and new-intent auto-pinning; gate/Quorum mutations and outbound notifications; managed environments, native workspaces, complete delivery/recovery operations, AWS extraction and operational backup/restore        |

Hosted agent execution remains disabled. No cloud qualification, provisioning
or paid inference was performed for these read and migration paths.

## Ordinary catalog authoring

The existing block and workflow editors now use real PostgreSQL/Blob writes.
Only a validated platform administrator can create, edit or remove user-library
definitions. The database holds the author's active-user fence through commit.
Writes never fall back to SYSTEM, and caller-supplied ownership/version/content
reference fields cannot replace the service's immutable identities.

Block bodies and scripts use the existing shared validation and content-addressed
references. Each body/script is limited to 1 MiB at the public API. Updates can
retain or explicitly clear those references; they never execute a script.
Candidate objects may remain after a failed publication for safe reconciliation;
automatic catalog-object garbage collection is not implemented.

Workflow authoring covers create/fork, metadata, whole phase trees, stage
placements, scope references/membership and rule references. Shared normalizers,
business-role validation, rule applicability and Cedar generation keep those
contracts aligned with AWS. New placements copy SYSTEM baseline scope membership
and authored stage responsibility defaults once. An explicit empty membership or
null responsibility remains explicit; later block edits do not change a saved
placement's roles.

An immutable workflow record stores both the authored definition and the
resolved execution snapshot. Unpinned placements in the authoring view follow
current block versions; publication captures concrete stage versions. Explicit
version and existing-intent reads use the published snapshot, never the live
authoring view. A placed stage must resolve before publication. Concurrent
structural edits serialize without losing one another, and callers may provide
`ifVersion` for an explicit optimistic precondition (`409` on a conflict).
Network failures are not automatically replayed as mutations.

Two Azure-specific safeguards preserve historical identity without changing
the AWS deployment: deleting a definition writes a retirement revision instead
of deleting its version history, and recreation never reuses a version number.
SYSTEM workflow IDs are reserved: fork one under a new ID rather than shadowing
the same workflow ID/version in another namespace. Block shadowing remains
supported. Published pins remain readable after retirement or recreation.

Apply PostgreSQL migration 12 explicitly before using these writes. This
semantic schema marker prevents an older host from treating retired definitions
as live; it does not rewrite existing catalog data. Historical transfer preserves
both authoring choices and resolved snapshots. Authoring a valid workflow still
does not enable hosted execution.

## Release registry and read-only selection

The existing AI-DLC version administration and contents components use their
original `/aidlc-releases`, `/aidlc-release-profiles` and
`/aidlc-release-channels` routes. No second registry UI or methodology rules
were added. AWS and PostgreSQL share the release DTOs, support-state policy,
channel eligibility, closure-upgrade decisions and capability-evidence collector.

Registration requires an already-published immutable closure. It records
evidence, starts hidden, and does not infer certification. Custom forks start
import-only. An explicit administrator promotion re-verifies the manifest,
catalog and every object, then applies the same authored-behavior guard as
AWS. Stored or caller-supplied claims cannot replace that evidence. The
`runnable` field describes methodology qualification, not permission to launch
an Azure worker.

Registry lists return stored evidence and label older analyzer revisions as
stale. They do not perform implicit repair writes. Promotion and qualifying
channel changes verify the immutable bytes independently of that cached display.

Only a platform administrator may register, approve, annotate, upgrade or move
channels. The author's active-user fence is held through the transaction.
Decisions use `expectedRevision`; channel creation requires an explicit `null`.
Channel moves and release decisions serialize together, so a concurrent
demotion cannot strand a valid pointer. A stable target must be certified,
except for the established current-platform-baseline exception.

Apply migration 17 explicitly before using the registry. Each decision appends
a revision; channel clearing appends a tombstone. Recreating a cleared channel
never reuses its old revision, so stale clients cannot clear the replacement.
Importer upgrades move only the selection pointer and retain its previous
closure in history. Existing intent pins and published bytes are not rewritten.
Historical transfer preserves these decisions as inactive audit records,
requiring fresh target registration and approval.

Ordinary users see only visible, selectable releases and a reduced selection
DTO without operator identities or storage addresses. Administrators may
inspect hidden/import-only contents. Block bodies/scripts are read from the
exact digest-verified closure, never from mutable SYSTEM definitions or an
AWS fallback.

Compiled/plan/grid previews accept `release` and optional
`releaseImporterRevision` for registered immutable snapshots. The separate
`libraryRelease` selector previews the authored workflow with that release
and current user-library overlays; the selectors cannot be combined.
Existing-intent context remains space-authorized and authoritative, including
older or hidden release pins. Inspecting an unpromoted fork does not grant
runtime qualification.

The existing `POST /workflows/{id}/rules?libraryRelease={releaseId}` authoring
route now uses that same registered release. The explicit selector is validated
even when a user-library rule shadows it. The current user copy takes precedence;
otherwise the rule must exist in the selected closure, with no fallback to a
mutable SYSTEM copy. Shared layer/applicability rules still decide attachment,
and an unpromoted custom fork remains ineligible for this runtime-matching view.
The transaction rechecks the active administrator and workflow revision after
reading release bytes. A new workflow version stores only the rule reference,
not copied rule definitions; existing workflow versions and captured intent pins
remain unchanged.

The channels response reports `executionEnabled: false`,
`pinningEnabled: false` and `publicationMode: operator-bundle`. The existing
dashboard keeps hosted test actions disabled and shows provider-appropriate
publication guidance instead of AWS Lambda commands. Stored channel changes
do not activate new-intent auto-pinning or hosted execution.

Upstream fetching, bundle construction and hosted seeding are not automated by
this provider. The storage boundary
`createPostgresLibrary(...).repository.publishReleaseBundle({ bundle, publishedBy })`
accepts a reviewed importer bundle, publishes immutable objects first and its
database marker last. It does not fetch source repositories, register a release
or call a model. Its local exercise uses repository fixtures, PostgreSQL and
Azurite; no user database was migrated or seeded.

### Offline operator publication

The local operator command accepts the `{ manifest, catalog, objects }` JSON
output of the existing release importer. By default it validates the complete
bundle without opening a database or using credentials:

```bash
npm run platform:release -- --file reviewed-bundle.json
```

It checks manifest/catalog digests, listed object bytes and publication limits,
and reports authored-behavior gaps as a count. This is **bundle integrity**, not
proof that the bytes came from the claimed upstream commit or certification of
runtime behavior. The operator must review provenance through the trusted
importer/source process; do not treat a synthetic test fixture as an upstream
release.

Publication requires an explicit apply decision and attribution:

```bash
npm run platform:release -- --file reviewed-bundle.json \
  --apply --published-by operator-id
```

Use the same explicit local operator settings as historical transfer:
`HISTORY_DATABASE_URL`, `HISTORY_BLOB_CONNECTION` and `HISTORY_BLOB_CONTAINER`.
The database must already have the reviewed schema and the Azurite container
must exist. Only loopback PostgreSQL/Azurite endpoints are accepted; ambiguous
connection-string fields and a differing SDK-resolved endpoint are refused.
There is no automatic schema migration, cloud credential discovery or
infrastructure provisioning.

Input must be a regular UTF-8 JSON file no larger than 128 MiB, including growth
during reading. Each object is limited to 5 MiB, the total object body set to
50 MiB, and each serialized manifest/catalog to 20 MiB. Validation is shared
with the storage publisher and runs before any object write. Object bodies and
credentials are not echoed in the command's report.

An identical publication can be reconciled idempotently. Different bytes cannot
replace existing immutable objects or a published marker. After an uncertain
failure, inspect storage before retrying; staged objects may remain without a
publication marker. The command never changes registration, approval, channel
pointers or execution state. Those remain separate administrator decisions.
