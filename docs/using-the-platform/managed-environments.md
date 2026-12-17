# Managed tools and environments

Platform administrators control the software available inside intent runtimes.
The platform ships one protected **Standard** environment and a catalog of tool
definitions. Administrators publish exact tool versions, compose those versions
into environments, and publish environment revisions that space owners can
assign.

Standard provides the protected AgentCore runtime plus Node.js and Python.
It also includes MarkItDown for agents to extract text and tables from PDF,
DOCX, and XLSX files already present in their workspace. Agents invoke
`markitdown path/to/document.pdf` when needed; the platform does not run an
automatic conversion step.

Standard does not build an image of its own: it uses the core AgentCore image.
Its **Image check** shows that image's ECR scan, read when the environments
service starts, on the published revision and on a core update that is waiting
to be published. Basic scanning scans the image once, on push; with ECR enhanced
scanning, later rescans show up as well, with the counts of up to five pages of
the scan result. A larger result, or one whose later pages are not read within
about ten seconds, is shown as partial counts; if the first page is not read in
that time, the check shows no scan.

A deployment update that rebuilds the core image, including an
[OS package refresh](../getting-started/setup.md#refresh-os-packages), stages a
core update for Standard; new intents use it only after it is published.
Environments built from an earlier core image keep its OS packages until a new
revision is built and published.

Java, Go, Rust, Maven, and Gradle are shipped as tool definitions, not as
predefined JVM, Go, Rust, or Polyglot environments. Administrators can add other
tools, such as a .NET SDK, without changing the application source.

## Quick start

Choose the path that matches your task:

| Goal                                              | What to do                                                                                                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Use the built-in Node.js and Python runtime       | Use **Standard**. New spaces use it unless a [different default](#set-the-default-environment-for-new-spaces) is set.                                                    |
| Create a Java, Go, Rust, Maven, or Gradle runtime | [Publish the required shipped tool versions](#publish-and-recommend-tools), [create an environment](#create-an-environment), then [publish it](#publish-an-environment). |
| Add another SDK or CLI                            | [Add and verify a tool](#add-a-new-tool), publish its exact version, then include it in an environment.                                                                  |
| Upgrade a tool without changing existing runs     | [Add the new tool version](#add-or-update-a-tool-version), create and publish a new environment revision, then create new intents.                                       |
| Make an environment available to a space          | [Assign the published environment](#select-an-environment-for-a-space) before configuring the intent's AI-DLC step.                                                      |
| Use an internal Nexus or Artifactory registry     | [Define the registry and select it](#package-registries) in a custom environment.                                                                                        |
| Diagnose a failed or blocked build                | Review [tool failures and security findings](#review-failures-and-security-findings) or [environment build evidence](#what-an-environment-build-verifies).               |

The normal flow is:

```mermaid
flowchart LR
    T["Publish exact tool versions"] --> E["Build an environment revision"]
    S["Standard<br/>Node.js + Python"] --> E
    E --> P["Publish the environment"]
    P --> A["Assign it to a space"]
    A --> I["Configure an intent<br/>runtime snapshot is pinned"]
```

Publishing a newer tool or environment revision never changes a configured
intent. The AI-DLC step captures the currently published revision of the
space-assigned environment when configuring a business draft for the first time.

## Detailed guide

### Access and responsibilities

The managed build views are under **Admin -> Environments** and require the
`platform-admin` role:

- **Tools** imports, builds, verifies, publishes, and recommends tool versions.
- **Environments** composes published tool versions into runtime images.

Space Owners select a published environment under **Space
Settings -> Environment**. Space Members can see the assignment but cannot
change it.

### The object model

| Object                   | Meaning                                                                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Standard**             | The protected AgentCore base, Node.js, Python, runtime files, user, entrypoint, port, and health behavior.                                             |
| **Tool family**          | A stable capability such as `java`, `go`, `rust`, `maven`, `gradle`, or `dotnet-sdk`.                                                                  |
| **Tool version**         | An immutable, verified tool artifact for one exact version and one architecture (arm64 or x86_64).                                                     |
| **Environment**          | A named toolchain based on one published environment.                                                                                                  |
| **Environment revision** | An immutable image recipe and runtime created from exact tool-version and base-revision snapshots.                                                     |
| **Space assignment**     | The environment whose current published revision will be used by new intents.                                                                          |
| **Intent snapshot**      | The exact environment revision, image digest, runtime target, compatibility version, and verification result captured at initial AI-DLC configuration. |

The important invariants are:

- Only published tool versions can be added to an environment.
- Only a `READY` tool version or environment revision can be published.
- Published tool versions and environment revisions are immutable.
- Publishing or recommending a tool version never rewrites an existing
  environment revision.
- Publishing a new environment revision affects new intents for assigned
  spaces. Existing intents stay pinned to their original runtime target.

### Shipped tool definitions

The catalog bootstrap creates these tool families and initial version
definitions:

| Tool           | Initial version | Dependency       |
| -------------- | --------------- | ---------------- |
| Java JDK       | `21.0.8`        | None             |
| Go SDK         | `1.27.4`        | None             |
| Rust Toolchain | `1.100.0`       | None             |
| Apache Maven   | `3.9.16`        | Recommended Java |
| Gradle         | `9.9.3`         | Recommended Java |

The scheduled bootstrap queues independent initial versions for import. Maven
and Gradle remain drafts until Java has a published recommended version because
their own functional checks require Java.

On a deployment that publishes the x86_64 core image (Instances compute
enabled), the bootstrap also creates an x86_64 version of each of the five
tools, next to the arm64 one, and starts the Java, Go, and Rust x86_64 builds.
Nothing is published or recommended automatically: the x86_64 versions wait
for the same build, review, publish, and recommend steps as the arm64 ones,
and x86_64 Maven and Gradle stay drafts until x86_64 Java is published and
recommended. See [x86_64 tool versions](#x86_64-tool-versions).

These are catalog entries only. They do not create space-selectable
environments by themselves.

### Tool-version lifecycle

The **Tools** workspace shows a visual path for every selected version:

**Define -> Build -> Check -> Publish -> Recommend**

The active step includes a waiting indicator while CodeBuild or ECR is still
working. **CodeBuild logs** are available as soon as the build supplies a log
URL, and **Open ECR** is available after the image exists.

| Status            | Meaning                                                                                      | Available action                                   |
| ----------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `DRAFT`           | Definition is editable and no build is active.                                               | Edit or start the build                            |
| `QUEUED`          | CodeBuild has been requested.                                                                | Wait or open **CodeBuild logs**                    |
| `BUILDING`        | Source import, installation, normalization, and functional checks are running.               | Open **CodeBuild logs**                            |
| `SCANNING`        | The immutable OCI artifact exists and ECR scan results are being evaluated.                  | Wait or open **ECR**                               |
| `SECURITY_REVIEW` | Critical or High findings, or a scan limitation, require an explicit administrator decision. | Review the findings or the scan limitation         |
| `READY`           | Source, artifact, scan decision, and verification evidence are complete.                     | **Publish**                                        |
| `PUBLISHED`       | The immutable version can be selected by environments.                                       | **Make recommended** when it should be the default |
| `FAILED`          | Import, installation, scan processing, or verification failed.                               | Inspect the error, edit, or retry                  |

Refreshing the browser is not required while a build is active; the view polls
the version until it reaches a reviewable or terminal status.

### Add a new tool

#### Prepare the source

Before opening the form, identify:

- An exact version.
- The architecture, `arm64` or `x86_64`. The architecture choice appears only
  when the deployment publishes the x86_64 core image; otherwise every version
  is arm64.
- The publisher's official Linux archive URL for that architecture.
- The distribution and publisher, for example **Amazon Corretto** and
  **Amazon Web Services**.
- The tool type, such as **Java JDK**, **Go SDK**, or **Other CLI**.

For the normal case, that is all the version form requires. The tool type
supplies the executable paths, environment variables, dependencies, version
command, and functional check. Open **Advanced options** only for an unusual
archive layout, installer, dependency, package prerequisite, or verification
command.

The optional advanced checksum fields can record a publisher-provided checksum
and public checksum-evidence URL. The platform always pins the downloaded
artifact to its calculated SHA-256 even when those fields are empty.

The import path accepts public HTTPS archives ending in:

- `.tar.gz`
- `.tgz`
- `.tar.xz`
- `.zip`

The source URL must not contain credentials, query parameters, fragments, or
embedded secrets. The platform rejects private, local, link-local, and
metadata-service destinations. The source download is bounded, redirects are
revalidated, and the archive is checked for traversal paths, unsafe links,
special files, excessive entry counts, and excessive expanded size.

Source uploads are not supported. Tool definitions import from public HTTPS
URLs so the retained source has an auditable publisher location.

Current import limits are:

| Limit                             | Maximum    |
| --------------------------------- | ---------- |
| Source archive download           | `1024 MiB` |
| Archive entries                   | `200,000`  |
| Expanded archive content          | `4096 MiB` |
| Normalized tool output            | `1536 MiB` |
| Final AgentCore environment image | `2048 MiB` |

#### Create the family and first version

1. Open **Admin -> Environments -> Tools**.
2. Choose **New tool family**.
3. Enter a human-readable **Name**, for example `.NET SDK`.
4. Enter or accept the stable lowercase **ID**, for example `dotnet-sdk`.
5. Enter the **Publisher**, **Category**, and **Description**.
6. Enter the **Exact version**.
7. Select the **Tool type**.
8. Select the **Architecture** when offered. It defaults to `arm64`.
9. Enter the **Linux ARM64 download URL** (or **Linux x86_64 download URL**).
10. Choose **Create and start build**.

Creating the family and creating its first version happen together. A tool
family can later contain multiple published versions. For the first version,
the family name and publisher are also used as the distribution identity.

The tool ID is a durable catalog key. Do not include the version in it. Use
`dotnet-sdk`, not `dotnet-sdk-8`. The version belongs to the tool-version
record.

#### Choose a tool type

Tool types fill in executable paths, environment variables, dependencies, the
version command, and a representative functional check:

| Tool type       | Functional verification                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------ |
| **Java**        | Runs `java -version`, compiles a class with `javac`, and runs it.                                      |
| **Go**          | Runs `go version`, builds a small Go program, and runs it.                                             |
| **Rust**        | Runs `rustc --version`, creates a Cargo project, builds it, and runs it.                               |
| **Maven**       | Runs `mvn --version` and validates a minimal project offline. Adds Java as a dependency.               |
| **Gradle**      | Runs `gradle --version` and executes a minimal task offline. Adds Java as a dependency.                |
| **.NET**        | Runs `dotnet --version`, creates a console project, builds it, and runs it.                            |
| **Generic CLI** | Runs the configured version command. Add a custom verifier when a version check alone is insufficient. |

Selecting a tool type is a starting point, not a bypass. Review the generated
executable paths and expected version before building.

#### Publisher checksum and source trust

The publisher checksum section is optional. Supply both:

- A SHA-256 or SHA-512 digest published by the vendor.
- A public evidence URL from which the platform can independently find that
  digest.

The catalog displays:

- **Publisher verified** when the downloaded archive matches the supplied
  publisher digest and the digest is also found at the independently fetched
  evidence URL.
- **Platform pinned** when the platform computed and retained its own SHA-256
  digest but no independently verified publisher evidence was supplied.

Both trust levels pin the imported source and resulting OCI artifact by digest.
Publisher verified adds independent evidence about who published the source.

The first successful source import is retained under its digest. Retrying an
installer or verifier correction reuses that retained source instead of
silently downloading a new archive.

#### Generated archive installation

Use generated installation whenever the archive already contains the desired
tool layout.

Set **Root folders to remove** to the number of wrapper directories that should
be removed during extraction. For example, an archive containing
`tool-1.2.3/bin/tool` needs one root folder removed when `bin/tool` should be
at the normalized tool root.

Generated installation extracts the verified archive without executing
publisher-supplied installation code.

#### Custom installation

Enable the custom installer only when extraction is insufficient. The Bash
script receives:

- `TOOL_SOURCE`: the read-only retained source archive.
- `TOOL_OUTPUT`: the writable directory that must contain the normalized tool.
- `TOOL_ARCHIVE_FORMAT`: the detected source format.

The installer runs inside a nested container with:

- No AWS credentials.
- No EC2 or ECS metadata access.
- No Docker socket.
- No host mounts other than the retained source and output directory.
- No access to private or link-local networks.
- Bounded CPU, memory, process count, temporary storage, and output size.

Public internet access is available to the installer. If the script downloads
additional mutable content, the published OCI digest remains immutable and
verified, but rerunning the script is not guaranteed to produce the same
artifact. Prefer the retained source archive and exact checksums whenever
possible.

Do not put credentials or secrets in installer scripts. The API rejects common
secret patterns, and definitions are visible to platform administrators.

#### Executables and dependencies

Under **Executables, dependencies, and custom verification**:

- List each executable as `name=relative/path`, for example
  `dotnet=dotnet` or `java=bin/java`.
- Select another tool family when this tool cannot be verified or used without
  it.
- Add required Debian packages as `package=exact-version`.
- Add non-secret variables as `NAME=value`.
- Use `${TOOL_ROOT}` when a variable should point at the normalized tool root.

A dependency resolves to that family's published recommended version for the
same architecture. A dependent version cannot build until every dependency has
a published recommended version of that architecture
(`TOOL_RECOMMENDED_DEPENDENCY_MISSING`), and a dependency of the other
architecture is rejected (`TOOL_ARCHITECTURE_MISMATCH`). The platform rejects missing families, self-dependencies,
dependency cycles, executable collisions, package-version conflicts, and
environment-variable conflicts. Versions that use the Maven or Gradle
verification preset must depend on the `java` family. A version without it is
rejected when it is created, edited, built, or retried: edit a draft or failed
version to add the dependency, or add a new version. Add other JDK
distributions as versions of that family rather than as a separate family.

#### Custom verification

Every version requires a version command and expected output. Use the optional
networkless verifier for additional behavior that the selected preset does not
cover.

The verifier:

- Runs as the non-root runtime user.
- Has no network access.
- Uses isolated writable caches for SDKs and build tools.
- Can read up to 32 text fixture files supplied in the form.
- Receives fixture files read-only.
- Must complete within the build's resource and time limits.

Use fixture files for a minimal real project, configuration file, or expected
output. Do not include credentials or production data.

#### Example: add a .NET SDK

1. Choose **New tool family**.
2. Set **Name** to `.NET SDK` and **ID** to `dotnet-sdk`.
3. Set **Publisher** to `Microsoft` and **Category** to `Language SDK`.
4. Enter the exact SDK version.
5. Select the **.NET SDK** tool type.
6. Enter Microsoft's official Linux ARM64 SDK archive URL (or the x64 archive,
   with **Architecture** set to `x86_64`).
7. Choose **Create and start build**.
8. Review the source, artifact, package inspection, and functional check.
9. Publish the version.
10. Make it recommended if it should be the default .NET SDK for new environment
    drafts.

This adds .NET as a selectable tool. It does not create or publish a .NET
environment automatically.

### What a tool build verifies

A successful CodeBuild job is only one part of the tool decision. The catalog
records evidence for:

1. **Source import**: validated public URL, resolved redirects, source size,
   platform SHA-256, and optional publisher evidence.
2. **Archive safety**: bounded entry count and expanded size, safe relative
   paths, safe links, and no special files.
3. **Installation**: generated extraction or sandboxed installer output.
4. **Artifact normalization**: executable paths exist, symlinks remain inside
   the tool root, and output stays within the tool-artifact size limit.
5. **OCI publication**: an immutable tool image and digest for the version's
   architecture. The build checks that the image architecture matches.
6. **SBOM**: an SPDX document generated from the normalized payload.
7. **Security scan**: ECR findings with severity, advisory, package, and
   package version where available, or a recorded administrator decision when
   ECR cannot scan the normalized artifact.
8. **Runtime compatibility**: the protected core digest and compatibility
   version used for verification.
9. **Version check**: the configured command contains the exact expected
   output.
10. **Functional check**: the selected preset and optional custom verifier run
    as the non-root runtime user.

The Tools view retains the source digest, trust level, official source link,
artifact digest, compressed size, runtime contract, findings, acceptance
identity, failure detail, and CodeBuild logs.

### Review failures and security findings

#### Build or verification failure

For a `FAILED` version:

1. Open **CodeBuild logs** and read the field-specific failure detail shown in
   the version.
2. Choose **Edit** when the archive layout, executable path, installer,
   package, variable, version command, or verifier is wrong.
3. Choose **Save and rebuild** to store the corrected definition and queue a
   new build.
4. Choose **Retry** only when the definition is already correct and the failure
   was transient.

The exact version string cannot be changed while editing. Create a new version
when the version number changes.

#### Security review

Critical or High ECR findings move the version to `SECURITY_REVIEW`; they do
not erase a successful artifact build. ECR Basic scanning cannot inspect some
normalized artifacts that intentionally contain no operating-system package
database. Those versions also move to `SECURITY_REVIEW` with the scanner
limitation retained as evidence.

With ECR enhanced scanning (Amazon Inspector), findings reach ECR some time
after Inspector completes a scan. A tool version or environment revision
therefore stays in `SCANNING` until five minutes after the scan completed. Its
severity counts then add up every page of the scan result; a result too large
to read in full also moves to `SECURITY_REVIEW`.

The evidence lists up to 100 findings, the most severe of every page read,
with a link to the image in the ECR console for the complete list. For a
result too large to read in full, the evidence and the acceptance confirmation
say that the counts are partial and that the unread findings may include
Critical or High vulnerabilities, and the validation evidence of an accepted
revision records the scan as `ACCEPTED`.

The administrator can:

- Leave the version unpublished and remediate its source or dependencies.
- Choose **Review package findings** when Critical or High package findings
  were detected, then explicitly continue to record the decision and move the
  version to `READY`.
- Choose **Continue without scan** when ECR cannot scan the artifact. The
  status shows the reason ECR gave, and the dialog explains that no package
  finding was checked.
- Choose **Rebuild** when the scan is unavailable. **Scan unavailable** means
  ECR could not scan the image, for example a `FROM scratch` artifact with
  basic scanning. **Scan expired** means ECR no longer scans the image because
  its scan eligibility expired. Rebuild builds and scans a new image of the
  same version.

While a version shows **Scan unavailable**, the status function reads its ECR
scan again periodically. After enhanced scanning is turned on, a scan ECR can
run goes through the same gate as a new build: Critical or High findings, or a
result too large to read completely, wait for review, and anything else makes
the version `READY`. A decision an
administrator takes in the meantime is kept. A decision covers the image and
scan shown when its dialog opened: if a recheck or a rebuild replaces them
before the administrator confirms, the platform refuses the decision, shows the
new scan, and asks for a new decision. If the image was deleted from the
repository, the version moves to **Needs attention** (`tool_image_not_found`)
and offers **Retry**, which rebuilds the image.

Acceptance does not publish the version. The findings and acceptance record
remain visible after publication and in every environment revision that
snapshots that tool version.

### Publish and recommend tools

Publishing and recommending are separate decisions:

| Action               | Effect                                                                                |
| -------------------- | ------------------------------------------------------------------------------------- |
| **Publish**          | Makes one exact immutable version available for explicit environment selection.       |
| **Make recommended** | Makes one published version the default for new selections and dependency resolution. |

**Publish** asks for confirmation and shows what the stored scan found, when it
was checked, and whether an administrator accepted it. The scan is not checked
again at that point and a published version cannot be unpublished, so to
decide on a current scan, choose **Rebuild and re-check** first. The version is
built and scanned again and its acceptance is discarded: Critical or High
findings, a scan that could only be partly read, or an image ECR cannot scan
send it back to review, and anything else returns it to `READY`.

Multiple versions of the same tool can remain published. Each architecture has
its own recommendation: one arm64 version and one x86_64 version per tool
family. **Make recommended** on an x86_64 version sets only the x86_64
recommendation, and the other way round.

Publishing a newer version does not automatically recommend it. Recommending a
new version:

- Changes the version selected when an administrator first enables that tool
  in an environment editor.
- Changes the dependency version automatically selected for tools such as
  Maven or Gradle.
- Marks affected environments of the same architecture with a tool-update
  warning. An x86_64 recommendation never flags arm64 environments.
- Does not change an existing environment revision.
- Does not change an active or completed intent.

Choosing **Replace recommendation** directly replaces the current recommended
version within that tool family. The existing recommendation does not need to
be removed first.

For shipped tools, publish and recommend Java before building Maven or Gradle.
This applies per architecture: x86_64 Maven and Gradle can only build once
x86_64 Java is published and recommended.

### Add or update a tool version

To add a newer version or another distribution:

1. Open the tool family in **Admin -> Environments -> Tools**.
2. Choose **Add distribution or version**.
3. Enter the distribution, publisher, exact version, architecture (when
   offered), and the Linux download URL for that architecture. The existing
   family supplies the tool type.
4. Choose **Create and start build**.
5. Review the lifecycle and evidence.
6. Publish the version.
7. Choose **Make recommended** or **Replace recommendation** only when the new
   version should become the default.

The prior published version remains selectable. Environments pinned to it
remain valid.

For example, add **Amazon Corretto** as another version in the existing
**Java JDK** family. Set **Distribution** to `Amazon Corretto`, **Publisher** to
`Amazon Web Services`, choose the exact Corretto version and archive, then
publish and replace the Eclipse Temurin recommendation if Corretto should
become the default. Both distributions remain selectable.

To correct an unpublished version, use **Edit** while its status is `DRAFT` or
`FAILED`. Published versions cannot be edited; create another version instead.

### Clone a version as a new tool family

A family has one recommended version per architecture, and recommending a
version flags every environment using the family to move to it. To keep two
major lines up to date side by side, for example the current and previous Java
major, give each line its own family.

1. Select a version in the tool family to copy.
2. Choose **Clone as new tool**. The **New tool family** form opens with the
   version's family details, download URL, installer, executables,
   dependencies, apt packages, environment variables, and verification. The
   name is set to `<name> copy`, and the family ID, exact version, expected
   version output, and publisher checksum and evidence URL are cleared.
3. Enter the new name, ID (optional), exact version, and download URL, and
   review the copied definition.
4. Choose **Create and start build**, then review, publish, and recommend the
   version as usual.

The original family is unchanged. A cloned family has its own tool ID, so it
does not satisfy another tool's dependency on the original family, such as
Maven's on Java, and one environment cannot select two families that provide
the same executable.

### x86_64 tool versions

x86_64 tool versions exist only on deployments that publish the x86_64 core
image, which `enable_instances_compute` provides (see
[Compute types](#compute-types-microvms-and-instances)). Without it the
**Architecture** field and the **Add x86_64 build** action are hidden, and the
API rejects x86_64 builds with `AMD64_CORE_IMAGE_MISSING`.

Each architecture is a separate tool version of the same family, with its own
download, checksum, build, security review, publication, and recommendation.
x86_64 versions build on an x86_64 CodeBuild fleet against the amd64 build of
the protected core, and their checks run natively on x86_64.

To add the x86_64 build of a version that exists for arm64:

1. Select the arm64 version in the tool family.
2. Choose **Add x86_64 build**. The form copies the version, layout, installer,
   and verification of the arm64 version and clears the download URL and
   publisher checksum.
3. Enter the publisher's x86_64 archive URL, and its checksum if you record
   one.
4. Review the installer when the arm64 version uses a custom installer
   script. A tool-type preset script, such as the Rust installer, is switched
   to the x86_64 target automatically; a script you edited by hand is copied
   unchanged and may still contain arm64-specific paths.
5. Choose **Create and start build**, then review, publish, and recommend the
   x86_64 version as usual.

An x86_64 environment can only select x86_64 tool versions and an arm64
environment only arm64 versions. x86_64 versions show an **x86_64** badge in
the version list.

Architecture-related errors:

| Code                                  | When                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------- |
| `AMD64_CORE_IMAGE_MISSING`            | An x86_64 tool build or x86_64 environment is requested and no x86_64 core image exists.    |
| `TOOL_ARCHITECTURE_IMMUTABLE`         | An edit changes the architecture of an existing version. Create a new version instead.      |
| `TOOL_ARCHITECTURE_MISMATCH`          | A tool depends on, or an environment selects, a tool version of the other architecture.     |
| `TOOL_RECOMMENDED_DEPENDENCY_MISSING` | A dependency has no published recommended version for the dependent version's architecture. |
| `BASE_ARCHITECTURE_MISMATCH`          | An environment derives from a base environment of the other architecture.                   |

### Select a specific Java, Go, Rust, or other tool version

Tool versions are selected on an environment revision, not globally:

1. Publish every exact version that administrators should be able to use.
2. Open **Admin -> Environments -> Environments**.
3. Create an environment or open an existing environment.
4. Enable the tool when it is not inherited from the base.
5. Select the exact published version from the version control.
6. Choose **Create Draft** or **Save as New Revision**.
7. Build, review, and publish that environment revision.

When a tool has only one published version, the editor shows its version and an
**Add** action; there is no redundant version selector. The tool can be removed
again before the revision is saved. A selector appears when:

- More than one published version is available.
- The base already includes the tool and a published version can override the
  inherited version.

The recommended version is preselected when a tool is enabled. It is a default,
not a restriction. Any published version shown by the selector can be chosen.

### Create an environment

Open **Admin -> Environments -> Environments** and choose **New environment**.

1. Enter a name and description. Optionally provide a stable environment ID;
   otherwise one is generated from the name.
2. Select a published **Base environment**. Use Standard unless the new
   environment intentionally extends another published custom environment.
3. Review the protected Node.js and Python versions and any tools inherited
   from the base.
4. Search or browse the tool catalog and choose **Add** for each capability.
   The recommended published version is selected initially.
5. Use the version selector when multiple published versions exist or when
   overriding a tool inherited from the base.
6. Review dependencies marked **Required** or **Automatic**. They are added at
   their recommended published versions.
7. Expand **Advanced settings** only when catalog tools do not cover the need.
   Add exact apt packages, non-secret environment variables, or restricted
   single-line build commands as structured rows.
8. Review the live **Composition** summary and projected compressed size.
   AgentCore runtime images must remain at or below `2048 MiB`.
9. Choose **Create draft**.
10. Open **Revisions**, select the draft revision, and choose **Build**.

Environment variables and build commands cannot replace protected runtime
behavior, inject secrets, change the runtime user, entrypoint, command, port,
or health contract, or overwrite protected platform variables.

### Compute types: microVMs and Instances

The **compute type** decides where and how an environment's agent sessions
run:

- **microVMs** (default) — serverless AgentCore microVMs with managed session
  storage (1 GiB at `/mnt/workspace`), billed per session.
- **Instances** — EC2 managed instances in the platform account, provisioned
  through AgentCore capacity providers, with a persistent EBS workspace volume
  per session, account-level controls (Savings Plans, ODCRs, data stays
  in-account) and sessions of up to 14 days.

Standard and newly created managed microVM runtimes explicitly select AgentCore
platform `V1` while [V2 qualification](https://github.com/aws-samples/sample-collaborative-ai-dlc/issues/719)
is pending. This keeps new runtimes on V1 when AWS changes its creation default
to V2. Existing managed environment revisions retain their runtime configuration;
updating the Terraform-managed Standard runtime applies the V1 setting. This
platform version is separate from the application's v2 intent execution model
and the numeric AgentCore runtime configuration version. Instances environments
continue to use their capacity-provider configuration.

The **architecture** (`arm64` or `x86_64`) is a separate choice: it decides
which image is built and which catalog tool builds apply, independently of
where the image runs.

An environment's compute is the pair `{ type, architecture }` — the compute
type (`microvms` | `instances`) and the CPU architecture (`arm64` | `x86_64`)
are independent axes. Which combinations a deployment can build and run is
exposed by `GET /environments/capabilities` as a matrix
(`combinations[].{type, architecture, available, reason?, allowedInstanceTypes?}`),
and the **Compute** selector renders exactly the available cells. Today the
matrix is:

| type \ architecture | arm64                           | x86_64                                                 |
| ------------------- | ------------------------------- | ------------------------------------------------------ |
| `microvms`          | default                         | not offered by the service yet                         |
| `instances`         | with `enable_instances_compute` | with `enable_instances_compute` + the amd64 core image |

#### Enable it on the deployment

The compute type is opt-in per deployment:

```hcl
enable_instances_compute = true

# Optional overrides (these are the defaults)
instances_allowed_instance_types       = ["m6i.large"] # x86_64; burstable (t-family) is not supported
instances_allowed_instance_types_arm64 = ["m7g.large"] # arm64 (Graviton); [] disables arm64 Instances
instances_workspace_gib                = 50
```

Enabling the flag provisions the x86_64 (amd64) build of the platform core
image and the VPC wiring the instances attach to, and grants the status lambda
the capacity-provider provisioning permissions. The Terraform variables are the
only source of this configuration: both the API (capability matrix and draft
validation) and the status poller (capacity-provider creation) read the same
values, and the Lambda code has no defaults of its own. When the flag is off (the default), the
Instances cells are unavailable in the capability matrix, the compute selector
only offers microVMs, and the API rejects Instances drafts with
`INSTANCES_COMPUTE_NOT_CONFIGURED`.

Turning the flag **off again** after Instances environments have been used
does not destroy anything that live runtimes depend on: the capacity-provider
operator role, the instance role and profile, and the operator role's
PassRole and KMS permissions are kept (capacity providers are retained and
keep referencing them), and existing capacity providers, runtimes, and
published revisions are left in place. New Instances drafts are refused, and no new image build of an existing
Instances environment is admitted until the flag is re-enabled (see below).
Workspace cleanup is not gated by the flag: the poller keeps its
`DeleteCapacityProviderSession` permission, so queued releases still complete
and intents on retained Instances runtimes can still be deleted.
An instance family is built for one architecture only, so each architecture
has its own allowlist; the capability matrix reports the list per cell, and an
architecture whose list is empty is reported as `NO_INSTANCE_TYPES` and cannot
be selected.
Changing an allowlist or `instances_workspace_gib`
produces a new capacity provider on the next runtime creation; runtimes
created earlier keep the provider they were built with.

**Instance role and volume encryption.** Capacity providers launch
instances with an instance role and profile the deployment creates,
`<project>-instances-instance-<env>`, under `iam_role_path` and with
`iam_permissions_boundary_arn`, so accounts that only allow roles under a set
path don't need AgentCore's default
`AmazonBedrockAgentCoreCapacityProviderDefaultInstanceRole`. The role carries
the AWS managed `BedrockAgentCoreRuntimeInstancesInstanceRolePolicy`, as the
default role does.

Workspace and root volumes are encrypted with `kms_key_arn` when it is set.
Otherwise they follow the account's EBS encryption settings: with encryption by default
on, EBS uses the account's default key. When that default key is customer
managed, the deployment resolves it and grants the capacity provider operator
role, which creates the volumes, use of it through EC2. The key's policy must
let IAM policies in the account grant its use (the default key policy does). A
default key in another account needs a key policy that authorizes both the
operator role and the deployment principal.
The deployment principal needs `ec2:GetEbsDefaultKmsKeyId` on every plan, and
`kms:DescribeKey` on the default key when `kms_key_arn` is empty and the
default is not `alias/aws/ebs`. It also needs the instance profile actions (`iam:CreateInstanceProfile`,
`iam:GetInstanceProfile`, `iam:AddRoleToInstanceProfile`,
`iam:TagInstanceProfile` and their removal counterparts) under `iam_role_path`. The lookup runs, and the role and profile
are created, even when `enable_instances_compute` is `false`.

Like any other change to the capacity provider configuration, the instance
profile and the key produce new capacity providers on the next runtime
creation; runtimes created earlier keep theirs. On an existing deployment with
Instances enabled, the first update after this change does the same, and a
deployment that already sets `kms_key_arn` starts encrypting new root and
workspace volumes with it. Changing `kms_key_arn` or the
account's default EBS key removes the operator role's access to the old key,
while existing volumes keep the old key: grant the operator role access to it
outside this deployment until no runtime uses it, or those runtimes cannot
attach their volumes.

**Build admission.** Every new image build of an existing environment —
**Build**, **Retry**, **Rebuild** and the bulk rebuild — is checked against
the same capability matrix before anything is created: if the environment's
compute cell is unavailable on the deployment (flag off, its architecture's
allowlist empty, or the x86_64 core image missing), the request is rejected
with the cell's code (`INSTANCES_COMPUTE_NOT_CONFIGURED`, `NO_INSTANCE_TYPES`,
`AMD64_CORE_IMAGE_MISSING`) and no revision, build context or CodeBuild run is
created. A bulk rebuild that names environments explicitly is rejected as a
whole and lists the unbuildable ones; the implicit "everything with an update"
rebuild skips them and reports them under `skipped`. Saving a draft is not a
build and stays allowed. Admission only gates new builds: published
revisions, intents already pinned to a snapshot (including resume and
rewind), and workspace cleanup keep working.

#### Create an Instances environment

With the flag enabled, **New environment** shows a **Compute** selector:

- one entry per available cell of the capability matrix, for example
  **Serverless microVMs (arm64)**, **EC2 Instances (arm64)** and
  **EC2 Instances (x86_64)**. Instances entries list the instance types the
  deployment allows for that architecture.

Both the compute type and the architecture are fixed at creation and cannot
be changed afterwards. The architecture — not the compute type — decides
which catalog tools and bases apply: an **x86_64** environment lists only
tool versions with an x86_64 build and derives from **Standard** (the build
swaps in the published core revision's x86_64 image variant) or from another
x86_64 environment; an arm64 environment — on either compute type — uses the
arm64 builds.

The build, security review, and publish flows are the same on both compute
types, with one difference on Instances: runtime validation first has to
provision an EC2 instance, so a cold start can take several minutes. The revision stays
`VERIFYING` while the poller re-attaches to the same validation session until
the instance is up (bounded by `MANAGED_INSTANCES_VALIDATION_MAX_POLLS`,
30 polls by default). The poll runs every minute and can outlast that
interval, so each revision's verification is leased to one poll at a time;
only the lease holder creates, reuses or releases the validation session. The
lease holder adopts a session retained by an earlier poll before it does
anything else, so every way the validation can end, including a failed
endpoint check, releases that session. Ending a validation is recorded before
it is irreversible: the outcome is written together with retiring the session
id (it is never invoked again), then the session is deleted or queued for
cleanup, then the revision becomes `READY` or `FAILED`. A poll that finds a
recorded outcome finishes it instead of validating again, so a failed write or
an interrupted poll never reuses a released session and never loses its
cleanup.

#### Persistent workspaces and cost

Each Instances session attaches a dedicated EBS workspace volume (gp3,
`instances_workspace_gib`, 50 GiB by default) mounted at `/mnt/workspace`. The
volume survives session stops, idle timeouts, and instance lifetimes — an
intent can resume exactly where it left off, including across parallel unit
lanes, which each get their own session and volume.

Because the volume persists, it also keeps billing until its session is
explicitly deleted. The platform distinguishes **stopping** a session (the
compute ends, the workspace is retained and re-attached by the next invocation
of the same session id) from **releasing** it (the workspace is deleted). The
volume retention policy is explicit and bound to the intent's lifetime:

| Event                                                                                  | Operation                                                                       | Workspace volume                                     |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------- |
| A stage is parked / a unit lane finishes                                               | stop                                                                            | retained — resume re-attaches it                     |
| A run ends `SUCCEEDED`                                                                 | none — the idle timeout ends the session                                        | retained — rewind relaunches into the same workspace |
| A run ends `FAILED`                                                                    | none — the idle timeout ends the session (stop when the init-ws callback fails) | retained — rewind relaunches into the same workspace |
| A run is `CANCELLED`                                                                   | stop                                                                            | retained — rewind relaunches into the same workspace |
| Rewind, relaunch, repair or recompose                                                  | stop                                                                            | retained — re-attached by session id                 |
| Compose, discussion assist                                                             | none — the idle timeout ends the session                                        | retained with the intent — the ids are reused        |
| A Quorum edit's apply step returns a result (applied or failed)                        | stop                                                                            | retained with the intent — the ids are reused        |
| A Quorum edit is rejected, its decision times out, or it fails before the apply result | none — the idle timeout ends the session                                        | retained with the intent — the ids are reused        |
| The intent is permanently deleted                                                      | **release**                                                                     | deleted with the intent                              |
| Environment runtime validation ends                                                    | **release**                                                                     | deleted (disposable session)                         |
| A space probe ends (capabilities, MCP or connection check)                             | stop (microVM) or **release** (Instances)                                       | stopped or deleted right after the probe             |

A workspace is part of the intent's state for as long as the intent exists:
a finished run can be rewound and a parked stage resumed, and both rely on
the checkout and conversation state on the volume. On deletion, every
session of the intent is stopped and released: the main session, all unit-lane
sessions (including lanes from earlier plans), every compose session, the
Quorum-edit session and one session per discussion thread. Each of these is
derived from a record that exists before the session is first invoked (unit,
compose and Quorum-edit rows, discussion threads), so none is missed. The
auxiliary sessions are not released earlier because their ids are reused, and
a deleted Instances session cannot be started again.

Space-level probes (CLI capabilities, **Test** on MCP servers and on an agent
connection) open a fresh session against the space's environment. On
Instances the probe first records its cleanup as durable work, deferred by 15
minutes so the poller does not race the probe, then runs, then deletes the
session and removes the record. If the response is lost or the delete fails,
the record stays and the poller deletes the session after the deferral. If
the record cannot be written, the probe does not run. The fallback
authentication qualification never opens a session on Instances: it uses the
authentication support the revision's validation recorded, and asks to
republish the environment if none was recorded. On microVM it opens a fresh
session and stops it once the probe answers. A release that
fails for any reason other than the session already being gone is queued as
durable cleanup work (`SESSION_CLEANUP#` records on the environment registry
table) and retried by the environments status poller until the volume is gone
— the same mechanism covers validation sessions. Whoever holds a session id
keeps it until the release is completed or queued: if queueing itself fails,
an intent delete returns `503` with nothing deleted, and a validation stays
`VERIFYING` with its session until the next poll, so the identity of a volume
is never dropped.

EC2 instances themselves start on demand and are reclaimed by the capacity
provider; you pay for instance time while sessions are active plus EBS storage
for volumes of intents that still exist.

### What an environment build verifies

The generated Dockerfile:

- Starts from the exact pinned base revision and digest.
- Copies each selected tool from its exact OCI digest.
- Installs exact apt package versions.
- Applies non-secret variables and restricted build commands.
- Restores the protected non-root runtime user.
- Retains the platform-owned runtime files, entrypoint, command, port, and
  health behavior.

The build then checks:

- The target architecture (arm64, or x86_64 for Instances environments) and
  the pinned base digest.
- Protected runtime files against the base.
- Non-root execution and writable workspace behavior.
- The generated SPDX SBOM.
- Tool version commands and representative builds.
- Container startup, `/ping`, shutdown, and runtime invariants.
- Final image size.
- ECR vulnerability findings.
- AgentCore runtime and endpoint creation.
- Capability and deterministic command checks through the created endpoint.

The revision reaches `READY` only after image validation, the security decision,
and AgentCore runtime validation succeed.

### Environment-revision lifecycle

The revision workspace shows the process as a visual path:

**Define -> Build -> Check -> Verify -> Publish**

The active Build, Check, or Verify step displays a waiting indicator.
CodeBuild logs are shown when available, and the ECR repository is linked after
the image has been created.

| Status            | Meaning                                                          | Available action                                |
| ----------------- | ---------------------------------------------------------------- | ----------------------------------------------- |
| `DRAFT`           | Editable recipe snapshot, not yet built.                         | **Build**                                       |
| `QUEUED`          | CodeBuild has been requested.                                    | Wait or refresh                                 |
| `BUILDING`        | The composed image and local checks are running.                 | Open **CodeBuild logs**                         |
| `SCANNING`        | ECR scan results are being evaluated.                            | Wait or open **ECR**                            |
| `SECURITY_REVIEW` | Critical or High findings require a recorded decision.           | **Review findings**                             |
| `VERIFYING`       | AgentCore runtime and endpoint validation are running.           | Wait or refresh                                 |
| `READY`           | All required checks passed or findings were explicitly accepted. | **Publish**                                     |
| `PUBLISHED`       | This is, or was, a published immutable revision.                 | Create another revision for changes             |
| `SUPERSEDED`      | A newer revision is now published.                               | Existing intent snapshots remain valid          |
| `FAILED`          | Image build, scan processing, or runtime validation failed.      | Inspect evidence and **Retry** when appropriate |
| `RETIRED`         | The environment no longer accepts changes or new assignments.    | No restore action is currently available        |

With ECR enhanced scanning, `SCANNING` lasts until five minutes after Amazon
Inspector completes the image scan, to give its findings time to reach ECR
(see [Security review](#security-review)).

The evidence view separates image-build success, security findings, and runtime
validation. A successful image can therefore remain visible even when it is
waiting for security review or later runtime validation fails.

### Publish an environment

Select a `READY` revision and choose **Publish**.

Publication atomically moves the environment's published-revision pointer. The
previous published revision becomes superseded but remains retained while
active intent snapshots reference its runtime artifacts.

After publication:

- The environment appears in **Space Settings -> Environment**.
- New intents in spaces already assigned to that environment use the newly
  published revision.
- Existing intents continue using their snapshotted revision and endpoint.
- Draft, failed, and ready revisions do not affect space execution until one
  is published.

### Update an environment

Environment revisions are immutable. Every change creates another draft
revision.

#### Use a newer tool version

1. Publish the new tool version.
2. Recommend it when it should become the default. Affected environments show
   a recommended-tool update warning.
3. Open the environment.
4. Open **Definition** and select the desired exact version in the tool list.
5. Review the composition summary and choose **Save as new revision**.
6. Open **Revisions**, then build, review, and publish the new revision.

The warning is informational. No revision changes until the administrator
selects versions and saves a new revision.

#### Use a newer base revision

When the published base changes, dependent environments show an update
warning. Choose **Rebuild on Latest Base** to clone the current recipe and
change only its pinned base revision.

The rebuilt revision still requires image validation, security review when
applicable, runtime validation, and manual publication.

When both base and tool updates are available, edit the environment and use
**Save as New Revision** so the exact tool selections are explicit.

#### Retry a failed revision

Use **Retry** only when the same recipe and pinned base are still valid. If a
newer base is required or the pinned digest is unavailable, use **Rebuild on
Latest Base** instead.

A failed attempt never replaces the currently published revision and never
changes space assignments.

### Select an environment for a space

1. Open the space.
2. Open **Space Settings -> Environment**.
3. Select a published environment.
4. Review its included tools, exact published revision, image digest, and
   runtime compatibility version.
5. Review repository compatibility warnings.
6. Choose **Assign Environment**.

Compatibility warnings compare detected repository stacks with the tools in
the selected environment. They are advisory; assignment is still allowed.

In the **Details** step of [space creation](projects.md#creating-a-space), choose
a published environment under **Workflow settings**, or keep the environment marked **(default)**.
The [default environment](#set-the-default-environment-for-new-spaces) is Standard
unless a platform administrator has chosen another. An explicit choice must pass
the published-runtime compatibility check when the space is created; if it no
longer does, creation stops so you can select another environment.

The assignment stores the environment ID, not a mutable container reference.
When a business draft is first configured in the AI-DLC step, the platform
resolves that environment's current published revision and snapshots:

- Environment ID and name.
- Revision ID.
- Image digest.
- AgentCore runtime ARN and version.
- Runtime endpoint.
- Runtime compatibility version.
- Verification result.
- Resolved tool versions.

API requests that create an already configured draft capture the same snapshot
at creation. Merely saving a business draft does not capture an environment yet.

Changing the space assignment affects only intents configured afterward.
Running, waiting, rewound, cancelled, and resumed intents continue to target
their original snapshotted runtime and endpoint.

Choose the environment before configuring the intent that should use it.

### Set the default environment for new spaces

Spaces created with the environment marked **(default)** use Standard unless a platform
administrator chooses another default:

1. Open **Admin -> Environments -> Environments**.
2. Select a published environment and choose **Set as default**. A star marks
   the current default in the list.

To go back to Standard, choose **Set as default** on Standard.

An environment can only be the default when its published revision passes the
same check as intent creation: published, verified, with a runtime and image
digest, and on a supported runtime compatibility version. Otherwise the change
is refused with the reason.

The default is read when a space is created and stored as that space's
assignment, so:

- Existing spaces keep their environment when the default changes.
- Space creators can choose another environment during creation, and space
  owners can change the assignment afterwards.
- If the default stops passing the check later, for example after a platform
  upgrade raises the runtime compatibility version, new spaces use Standard and
  the projects Lambda logs a warning. Creation with the default environment is never
  blocked by an unavailable default.

The default environment cannot be retired: retiring it returns
`DEFAULT_ENVIRONMENT`. Choose another default first.

Signed-in users can read the default environment ID with
`GET /environments/settings/default`. Platform administrators can also read its
audit details and change the setting with `PUT /environments/settings/default`,
using a body of `{ "environmentId": "<id>" }`.

### Package registries

Teams that keep their libraries in an internal Nexus or Artifactory repository
need the package tools of an agent to use it. A platform administrator defines
the registry once and selects it in a custom environment. Agents of intents on
that environment then install packages from it; no repository needs a registry
file or a credential of its own.

#### Set up a registry

1. Open **Admin -> Package registries** and choose **Add registry**.
2. Enter a name, choose the **Tool family**, and paste the repository URL that
   Nexus or Artifactory shows for the repository, including its path. The form
   shows an example of both for the chosen family.
3. Choose the **Mode** and the **Authentication**, and paste the CA
   certificate when the registry uses a certificate of a private CA.
4. Choose **Test connection**. The result names one cause and one fix.
5. Save. The platform tests the connection again before it stores anything.
6. Open **Admin -> Environments -> Environments**, select a custom environment,
   open its **Package registries** tab, tick the registries under **Registries
   of this environment**, and choose **Save selection**.

Intents started afterwards on that environment use the registries. The
Standard environment cannot select package registries: create a custom
environment based on Standard to use one.

Use an account that can only read packages. A package tool cannot authenticate
without reading the credential, so an agent can read the credential it uses;
agents never need to publish.

#### Families, tools, and modes

| Tool family | Tools it configures       | **Replace**                               | **Additional**                                                   |
| ----------- | ------------------------- | ----------------------------------------- | ---------------------------------------------------------------- |
| npm         | npm, npx, pnpm, yarn, bun | The registry becomes the default registry | The registry is used only for the listed scopes, such as `@acme` |
| Maven       | Maven, Gradle             | The registry mirrors Maven Central        | The registry is an extra repository for dependencies and plugins |
| Python      | pip, uv                   | The registry becomes the index            | The registry is an extra index                                   |

**Replace** is the default for every request that an additional registry or a
repository setting does not serve. The files the platform writes for a replace
registry name no public registry, and the platform adds no fallback: when the
internal registry cannot be reached, the tool's own error reaches the agent.

**Additional** is used beside the default. For Maven and Python, a package
name that exists on both the public and the internal registry may then be
served by either (dependency confusion); choose **Replace** to avoid this.

An environment can select at most one replace registry for each family, and
two additional npm registries of one environment cannot share a scope.

Authentication is **None**, **User name and password**, or **Token**. pip and
uv can send only a user name and a password, so a Python token is sent as the
password of the user `__token__`. A URL that starts with `http://` is not
encrypted and can be used only without authentication. The password or token
is write-only: no page and no API response shows it again, and an empty field
on edit keeps the stored value.

#### Replace is a default, not a block

The platform configures the tools at the level of the user account that runs
the agent. It does not change, remove, or rewrite a registry setting that a
repository carries, and each tool applies its own precedence rules:

| Tool            | What the platform writes                 | Repository settings that take precedence                                                                                                                                                                |
| --------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| npm, npx, pnpm  | `~/.npmrc`                               | A `.npmrc` in the repository, `publishConfig`, `npm_config_*` variables, and `--registry` on the command line                                                                                           |
| yarn 1          | `~/.npmrc`                               | A `.npmrc` or `.yarnrc` in the repository, and the `resolved` URLs of an existing `yarn.lock`                                                                                                           |
| yarn 2 or later | `~/.yarnrc.yml`                          | A `.yarnrc.yml` in the repository and `YARN_*` variables                                                                                                                                                |
| bun             | `~/.bunfig.toml` and `~/.npmrc`          | A `bunfig.toml` or `.npmrc` in the repository                                                                                                                                                           |
| Maven           | `~/.m2/settings.xml`                     | Repositories of the `pom.xml` other than Maven Central are still asked directly, because a replace registry mirrors `central` only. A `.mvn/maven.config` or `-s` that names another settings file wins |
| Gradle          | An init script under `~/.gradle/init.d/` | A build that declares repositories of its own, in `settings.gradle` or in a project, keeps exactly those. The platform adds its repositories only where the build declares none                         |
| pip             | `~/.config/pip/pip.conf`                 | `PIP_INDEX_URL` and `PIP_EXTRA_INDEX_URL`, a `pip.conf` of a virtual environment, `--index-url` on the command line or in a requirements file                                                           |
| uv              | `~/.config/uv/uv.toml`                   | A `uv.toml` or `[tool.uv]` in `pyproject.toml` of the repository, `UV_INDEX_URL` and `UV_DEFAULT_INDEX`, and `--index-url` on the command line                                                          |

The credentials of a registry are written for the URL of that registry only.
A request that a repository setting sends to another registry carries no
credential of an internal registry.

A lock file that records public URLs is such a repository setting too. To
enforce that agents use only the internal registry, use one of two controls
outside this feature:

- a strict [sandbox allowlist](agent-sandboxing.md#domains-for-each-harness)
  that contains the registry host and no public registry, or
- an agent network without public egress.

#### When a change takes effect

- Registries are used by agents during intents, not during the image build. An
  environment build never contacts them.
- A changed selection applies to intents started after the change. An intent
  captures the list of registries its environment selects when it starts; a
  running, waiting, or restarted intent keeps that list.
- An edited registry definition applies from the next stage of running
  intents. Each stage reads the URL, mode, scopes, authentication, CA
  certificate, and secret of every registry on its list together when it
  starts, so a credential is sent only to the URL stored with it. A stage that
  is already running is not changed.
- Registries are not inherited from the base environment. Each environment
  has its own selection, and the selection is a property of the environment,
  not of a revision: saving it builds nothing.

A registry that an environment selects cannot be deleted; the message names
the environments. Deleting an unselected registry, or changing its mode or
scopes, shows the number of running intents that still have it on their list.
Their next stage fails with the reason **A package registry of the environment
could not be prepared for the package tools** (`package_registry_error`) and a
message that names the registry. The same reason is shown when a stored
credential cannot be read, when an edit makes two registries of one intent
serve the same requests, or when the files cannot be written. The platform
never lets a stage run without the registry instead.

For the stage, the platform's files replace a file of the same name in the
home directory of the image, and the image's file is put back when the stage
has ended. The files are readable by the agent's account only, and nothing is
written into the checkout.

#### Connection test

The test runs in the agent runtime, on the network that agents use, with the
values of the form. It reports one of these results:

| Result                  | Meaning                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------- |
| Passed                  | The registry answered and accepted the settings                                        |
| Host not resolved       | Check the URL and that the agent network resolves internal host names                  |
| Connection failed       | Check the port, firewalls, security groups, and routes                                 |
| Certificate not trusted | Add the CA certificate, or check the host name and expiry of the registry certificate  |
| Credentials rejected    | Check the account and that it may read from the repository                             |
| Not a registry          | The URL was not found or is not a registry of the chosen family                        |
| Unexpected answer       | A proxy, login page, or redirect to another host answered. Credentials never follow it |
| Address not allowed     | Link-local addresses are refused                                                       |
| Could not run           | The agent runtime is unavailable, too old, or did not answer in time                   |

The platform tests on every save of a new registry and of an edit that changes
the URL, authentication, or CA certificate, and it tests the selected
registries when a selection is saved unless they passed within the last ten
minutes. When a test does not pass, nothing is saved; the page shows the cause
and the fix and offers **Save anyway**. A registry saved that way has the
status **Not verified**, with the administrator and the time. The other
statuses are **Verified** and **Failed**; **Test** in the list repeats the
test with the stored values.

The test runs in the Standard runtime. It shows that the registry is reachable
from the agent network; it does not run a package tool of the custom
environment.

#### Agent sandboxing

When [agent sandboxing](agent-sandboxing.md) is on with
`network.strictAllowlist`, agents reach a registry only when its host is in
`network.allowedDomains`. The registry form and the environment's selection
show a warning that names the host when it is missing. The platform does not
change the sandbox policy: add the host under **Admin -> Agents -> Sandboxing**
and apply the policy. The connection test itself does not run under the
sandbox policy.

#### What other users see

Only platform administrators can list, read, add, change, delete, or test
registries and change an environment's selection; the API answers everyone
else with `403` and `PLATFORM_ADMIN_REQUIRED`. Where an environment is offered
or shown, in **Space Settings -> Environment** and in the **Details** step of
space creation, a signed-in user sees the name and the tool family of each
registry the published environment selects, and nothing else: no URL, mode,
scope, status, authentication, or certificate.

#### Limits

- At most 50 registries on the platform and 10 selected for one environment.
  The pages say so when a limit is reached.
- A name has at most 64 characters, a secret 4096, a CA bundle 10 certificates
  and 32 KiB, and an additional npm registry 20 scopes.
- The environment's published image must be able to configure registries. For
  an environment published before this feature, saving a selection is refused
  with `PACKAGE_REGISTRY_RUNTIME_TOO_OLD` until a new revision is built and
  published.
- A tool that the environment does not contain is skipped without an error.
  The platform does not install pnpm, yarn, Maven, Gradle, or uv; add them to
  the environment as tools.
- yarn 1 sends the credentials of a replace registry only for scoped packages,
  and cannot use a secret that contains `${NAME}`. Use yarn 2 or later, or
  npm, with such a registry.
- Gradle needs version 6.8 or later.
- A private CA reaches Maven and Gradle through a copy of the JDK trust store,
  built when the environment contains a JDK. uv and tools on Node.js receive
  it through `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS`, the only variables a
  stage gains, and only when a registry has a CA certificate. Workflow sensors
  run with a fixed environment; of the stage they receive these two variables
  and nothing else, so a sensor that calls uv or a tool on Node.js can reach a
  registry with a private CA.
- An MCP server secret can no longer be named `SSL_CERT_FILE` or
  `NODE_EXTRA_CA_CERTS`.

#### API

All calls are under `/environments` and need a platform administrator unless
noted.

| Call                                                          | Purpose                                                                                                           |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `GET /environments/settings/registries`                       | List the registries with their status and the environments that select them                                       |
| `POST /environments/settings/registries`                      | Test and add a registry. `saveAnyway: true` stores it without a passed test                                       |
| `POST /environments/settings/registries/test`                 | Test the values of a form without storing anything                                                                |
| `GET`, `PUT`, `DELETE /environments/settings/registries/{id}` | Read, change, or delete a registry. `PUT` carries the `revision` that was read; `DELETE` takes it as `?revision=` |
| `POST /environments/settings/registries/{id}/test`            | Repeat the test with the stored values                                                                            |
| `GET /environments/{environmentId}/registries`                | The selection. Other signed-in users get `{ registries: [{ name, family }] }` of a published environment          |
| `PUT /environments/{environmentId}/registries`                | Save the selection: `{ registryIds, saveAnyway? }`                                                                |

A save whose test did not pass answers `422` with
`PACKAGE_REGISTRY_TEST_FAILED` and the test result; nothing is stored.

A selection is saved only while every selected registry is still the one that
was tested. When a registry is changed or deleted while the selection is
tested, the save answers `409` with `PACKAGE_REGISTRY_CHANGED` and stores
nothing: reload the page and save the selection again.

### Audit an intent's environment

Intent details and audit output show the immutable environment snapshot used by
the run. Use those values when diagnosing a difference between two runs:

- A space may have been reassigned after the older intent was created.
- A newer revision may have been published for the same environment ID.
- A tool recommendation may have changed without that tool version being
  incorporated into the published environment.

The space setting describes what the next intent will use. The intent
snapshot describes what that specific intent actually uses.
