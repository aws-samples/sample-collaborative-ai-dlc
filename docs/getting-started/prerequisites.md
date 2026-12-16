# Prerequisites

Before you begin, install and verify the following tools.

## Local development

To run AIDLC Collaborative locally, install the following tools.

| Tool        | Version        | Purpose                                                      |
| ----------- | -------------- | ------------------------------------------------------------ |
| **Node.js** | 22.22 or later | Runtime for the frontend and Lambda functions                |
| **npm**     | 10 or later    | Package manager (ships with Node.js)                         |
| **Git**     | 2.x            | Repository cloning and branch management for agent execution |

Run the following commands to verify your local development environment.

```bash
node --version   # Expected output: v22.22.0 or later
npm --version    # Expected output: 10.x or later
git --version    # Expected output: 2.x
```

## AWS deployment

To deploy AIDLC Collaborative to AWS, install the following additional tools. For detailed deployment instructions, see [Setup](setup.md).

| Tool                                                                                                                  | Version          | Purpose                                                                               |
| --------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------- |
| [Terraform](https://developer.hashicorp.com/terraform/install)                                                        | 1.11 or later    | Infrastructure provisioning                                                           |
| [AWS Command Line Interface (AWS CLI)](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) | 2.27.53 or later | AWS resource management and credential handling                                       |
| curl                                                                                                                  | HTTPS support    | Authenticated Public ECR base-image manifest preflight                                |
| [Docker](https://docs.docker.com/get-docker/) (default)                                                               | 20.10 or later   | Lambda packaging and container builds; alternatives use the override documented below |

Run the following commands to confirm the default Docker-based deployment tools are installed. If you use an alternative container runtime, follow the section below instead of the Docker verification command.

```bash
terraform --version  # Expected output: v1.11 or later
aws --version        # Expected output: aws-cli/2.27.53 or later
docker --version     # Expected output: Docker version 20.10 or later
```

### Using an alternative container runtime

Docker is the default container runtime; no configuration is needed when its standard socket is available. `DOCKER_HOST` selects the Docker Engine API socket that Terraform's `kreuzwerker/docker` provider connects to when it builds and pushes the container images. The installer does not invoke or require a container-runtime CLI.

Because the image build talks to the Docker Engine API socket (rather than shelling out to a CLI), **any runtime that exposes such a socket works**. Point `DOCKER_HOST` at the runtime's socket and the build behaves exactly as it does with Docker.

| Runtime                             | Docker API socket               | Status                      |
| ----------------------------------- | ------------------------------- | --------------------------- |
| Docker (default)                    | standard `/var/run/docker.sock` | Supported                   |
| Podman                              | derived at runtime (see below)  | Verified end-to-end         |
| Rancher Desktop (dockerd/moby mode) | `~/.rd/docker.sock`             | Verified end-to-end         |
| Colima                              | `~/.colima/default/docker.sock` | Compatible (same mechanism) |
| OrbStack                            | `~/.orbstack/run/docker.sock`   | Compatible (same mechanism) |

Podman example:

```bash
# macOS
podman machine start
export DOCKER_HOST="unix://$(podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}')"

# Rootless Linux (after starting `podman system service`)
export DOCKER_HOST="unix://$(podman info --format '{{.Host.RemoteSocket.Path}}')"
```

Rancher Desktop example (set the container engine to **dockerd (moby)** in Rancher Desktop settings):

```bash
export DOCKER_HOST="unix://$HOME/.rd/docker.sock"
```

!!! warning "Finch and CLI-only build tools are not supported"

    Finch does not expose a Docker Engine API socket by default, so there is no socket for `DOCKER_HOST` to use and the Terraform image build cannot run. The same applies to daemonless/CLI-only build tools such as Buildah, nerdctl, Kaniko, and BuildKit. Use Docker, Podman, or another socket-based runtime from the table above.

You must also have an AWS account with permissions to manage the following services. Services marked _(optional)_ are only needed when the matching feature is enabled. For the resources created in each service and the services called only at runtime, see [AWS services](../concepts/aws-services.md).

| Category      | Services                                                                                                                                                                                |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compute       | AWS Lambda, Amazon ECS with Fargate (Yjs collaboration server), Application Auto Scaling, Amazon Bedrock AgentCore (agent runtime), AWS CodeBuild (managed environment images)          |
| Networking    | Amazon VPC, Amazon API Gateway (REST and WebSocket), Amazon CloudFront, Elastic Load Balancing, Amazon Route 53 _(optional)_                                                            |
| Storage       | Amazon S3, Amazon DynamoDB, Amazon Neptune                                                                                                                                              |
| Security      | Amazon Cognito, AWS Identity and Access Management (IAM), AWS KMS, AWS Secrets Manager, AWS Systems Manager Parameter Store, AWS WAF _(optional)_, AWS Certificate Manager _(optional)_ |
| Integration   | Amazon Elastic Container Registry (Amazon ECR), Amazon EventBridge, Amazon SQS, AWS Cloud Control API (AgentCore deployment)                                                            |
| Observability | Amazon CloudWatch (Logs and alarms)                                                                                                                                                     |

At runtime the application also calls Amazon Inspector (managed environment image scan results), the AWS Price List API (Bedrock cost estimates), and Amazon Bedrock (model discovery and invocation). CodeCommit is optional for spaces using it as their code host. If service control policies restrict these calls, permit the Regions actually used:

- **Amazon Inspector:** the deployment Region.
- **AWS Price List:** `ap-south-1` for deployments in `ap-*` Regions; `us-east-1` for all other deployments.
- **Amazon Bedrock:** the configured Bedrock Region (`bedrock_region`, defaulting to the deployment Region) and, in IAM mode, the inference Region selected for the platform or space connection. Include any destination Regions required by the chosen cross-Region inference profiles.
- **AWS CodeCommit:** the repository's Region, using the external access role described in [CodeCommit setup](setup.md#codecommit-code-host).

## Optional tools

The following are optional. Set them up to enable additional features.

| Item                    | Purpose                                                                                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **AWS credentials**     | Required for large language model (LLM) features through [Amazon Bedrock](https://docs.aws.amazon.com/bedrock/latest/userguide/what-is-bedrock.html)                   |
| **Provider OAuth apps** | GitHub / GitLab / Jira Cloud OAuth apps enable code-host and tracker integration — see [Setup → Configure provider OAuth apps](setup.md#configure-provider-oauth-apps) |
| **Custom domain**       | An ACM certificate in `us-east-1` covering the hostname, or a Route53 hosted zone for Terraform to request one — see [Setup → Custom domain](setup.md#custom-domain)   |
| **Enterprise SSO**      | An OIDC/SAML application in the external IdP and, for OIDC, a Secrets Manager client secret — see [Enterprise SSO](enterprise-sso.md)                                  |

## Agent authentication

Agents authenticate using API keys or a dedicated Bedrock IAM inference role configured through the platform UI. Platform administrators select **Keys** or **IAM** mode in **Admin → Agents → Platform Agent Credentials**; Kiro uses its own API key in either mode.

An agent CLI cannot reach its model until an effective credential is configured — the Bedrock AgentCore runtime has no IAM-role fallback. For API keys, a user can provide a personal credential in **Account Settings**, a Space Owner can provide a shared credential in **Space Settings → Agent**, or a platform admin can provide a fallback in **Admin → Agents**. Key resolution is independent per provider and follows `personal > space > platform`.

### Kiro CLI API key (required for the Kiro CLI driver)

Kiro API keys are turned **off by default**. A Kiro administrator must first enable them in the Kiro console (**Settings → Kiro settings → Enable users to generate API keys → On**). Users can then sign in to the Kiro portal and generate a key. See the [Kiro API keys documentation](https://kiro.dev/docs/enterprise/governance/api-keys/) for details.

Save the key as the **Kiro API Key** at the intended personal, space, or platform scope. AgentCore resolves the selected opaque binding for each invocation and provides the value to Kiro as `KIRO_API_KEY`.

### Amazon Bedrock API key (Keys mode for Claude Code, OpenCode, and Codex)

Generate an Amazon Bedrock API key in the AWS Console (**Amazon Bedrock → API keys → Generate long-term API key**, scoped to your account and region). Save it as the **Bedrock Bearer Token** at the intended personal, space, or platform scope. AgentCore injects the selected value for that invocation as `AWS_BEARER_TOKEN_BEDROCK`.

This token is required for Claude Code, OpenCode, and Codex agents in **Keys** mode. The Bedrock AgentCore runtime's IAM role intentionally has no Amazon Bedrock model-invocation permissions, so a missing token does not fall back to that role.

For Codex, additionally enable access to the OpenAI models (`openai.gpt-5.*`) in the Bedrock console for your Region — Codex uses Bedrock's OpenAI-compatible Responses API, and the models are Region-limited. See [Use Codex with Amazon Bedrock](https://help.openai.com/en/articles/20001252-use-codex-with-amazon-bedrock). (GPT models are also available through Kiro, but Kiro accesses them via its own API key — no Bedrock model access is involved there.)

### Amazon Bedrock IAM (alternative to a Bedrock API key)

In **IAM** mode, the credential broker assumes a dedicated external inference role and supplies temporary credentials to Claude Code, OpenCode, and Codex. Platform administrators configure a platform connection and optional space overrides; personal Bedrock keys do not apply. The inference account and Region can differ from the deployment. See [Bedrock IAM](../using-the-platform/bedrock-iam.md) for setup, trust policies, and permissions.

### Bedrock gateway (Keys mode through your own gateway)

If your organization routes Bedrock traffic through a gateway that accepts the Bedrock `InvokeModel` API with a Bearer key, set `bedrock_gateway_url`. The **Bedrock Bearer Token** field is then labelled **Bedrock Gateway Key** and takes a gateway key, and Claude Code sends inference to the gateway instead of Amazon Bedrock. OpenCode and Codex cannot use a gateway key. See [Bedrock gateway](../using-the-platform/bedrock-gateway.md) for the requirements and the setup steps, including the order to follow on a deployment that is already in use.

### Where API keys are stored

API keys are stored in **AWS Systems Manager Parameter Store** as `SecureString` parameters:

- Platform: `/<project_name>/<environment>/<credential-name>`
- Space: `/<project_name>/<environment>/projects/<project-id>/agent-credentials/<credential-name>`
- Personal: `/<project_name>/<environment>/users/<user-id>/agent-credentials/<credential-name>`

The credential name is `bedrock-bearer-token` or `kiro-api-key`. An unset platform credential holds the literal value `placeholder`, which the platform treats as "not configured"; clearing a space or personal credential deletes that scoped parameter so resolution can fall through.

## AWS credentials for deployment

AIDLC Collaborative infrastructure still requires valid AWS credentials for deployment and AWS resource management. Agent CLI model calls use the effective Kiro or Bedrock key, or the temporary inference-role credentials in IAM mode.

Without an effective agent credential, users can still browse the application and edit draft intents, but credential-backed AI composition, Quorum assists, and intent start are unavailable.

### Public ECR permissions for container builds

The deployment identity needs the following additional permissions to pull the
pinned AgentCore and Yjs base images with authentication. Private ECR push
permissions alone do not grant Public ECR access. Add these statements to the
deployment policy; runtime application roles do not need them:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "ecr-public:GetAuthorizationToken",
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": "sts:GetServiceBearerToken",
      "Resource": "*",
      "Condition": {
        "StringEquals": {
          "sts:AWSServiceName": "ecr-public.amazonaws.com"
        }
      }
    }
  ]
}
```

Public ECR authentication uses **`us-east-1`**, including when deploying the
application in another Region. Region restrictions in deployment policies or
organization policies must permit this token request. Tokens last 12 hours.
See AWS's [authentication guide](https://docs.aws.amazon.com/AmazonECR/latest/public/public-registry-auth.html)
and [GetAuthorizationToken permissions](https://docs.aws.amazon.com/AmazonECRPublic/latest/APIReference/API_GetAuthorizationToken.html).

### Read permissions for the deployed code check

After every apply, the deployment script [checks that AWS runs the code it built](setup.md#check-the-deployed-code). The deployment identity needs these read actions, which a deployment policy that manages the stack usually already grants:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "lambda:GetFunctionConfiguration",
        "lambda:GetAlias",
        "ecr:DescribeImages",
        "ecs:DescribeServices",
        "ecs:DescribeTaskDefinition",
        "ecs:ListTasks",
        "ecs:DescribeTasks",
        "bedrock-agentcore:GetAgentRuntime"
      ],
      "Resource": "*"
    }
  ]
}
```

The check does not call `lambda:GetFunction`, which returns a download link for the function code. It reads the AgentCore runtime with the AWS CLI's `bedrock-agentcore-control` commands, available from AWS CLI 2.27.53; the deployment script stops before the plan when the AWS CLI is older.

Automatic Public ECR authentication applies to the updated deployment script and
reusable deployment workflow. Managed installations of older tagged releases still
use their bundled deployment scripts and do not receive this authentication
automatically. On paths using this authentication, a failure stops deployment
before apply or retired-task changes. Keep BuildKit enabled: the locked provider's
legacy builder does not forward this auth session.

### Neptune instance class

The Neptune instance class defaults to `db.t3.medium` and is set with `neptune_instance_class`. The burstable `db.t3.medium` and `db.t4g.medium` classes have 2 vCPUs and 4 GiB of memory; AWS offers them for development and testing, [not for production](https://docs.aws.amazon.com/neptune/latest/userguide/instance-types.html). For production, set a memory-optimized class such as `db.r7g.large` and watch `FreeableMemory` and `BufferCacheHitRatio`.

Setting `neptune_instance_class` to a different class modifies the instance in place. The cluster has a single instance, so the graph database is unavailable for several minutes while it restarts:

- By default the change waits for the cluster's weekly maintenance window, and every plan shows it again until then. Set `neptune_apply_immediately = true` to restart during the apply instead, ideally when no intent is running.
- The deployment plan check prints a warning for the class change.
- Keep `neptune_instance_class` set once changed. Removing it returns the instance to `db.t3.medium`, which restarts it again, and does not cancel a change still pending for the maintenance window.
- To roll back, set the previous class. That restarts the instance again.

Take a manual cluster snapshot before changing the class, because Neptune stores the canonical artifact content.

### KMS permissions for infrastructure encryption

The example tfvars leaves `kms_key_arn` empty. DynamoDB remains encrypted at rest with the AWS-owned key, a new Neptune cluster is encrypted with the AWS managed `aws/rds` key, and the deployment principal does not need KMS administration permissions.

To use a customer-managed key for DynamoDB, a new Neptune cluster and Instances root and workspace volumes, supply its full key ARN in `kms_key_arn`. The key must be managed outside this Terraform stack. Its key policy must enable IAM authorization for the deployment account (or directly authorize the principals below); an explicit service-principal grant to DynamoDB alone is not sufficient.

Neptune fixes encryption when a cluster is created, and changing it would replace the cluster. Terraform therefore leaves an existing cluster's encryption as it is, including a cluster created unencrypted before this setting existed. To encrypt such a cluster, [restore a snapshot of it to a new encrypted cluster](https://docs.aws.amazon.com/neptune/latest/userguide/encrypt.html#encrypt-limitations).

The deployment principal needs `kms:DescribeKey`, `kms:Encrypt`, `kms:Decrypt`, `kms:ReEncrypt*`, `kms:GenerateDataKey*`, and `kms:CreateGrant` on the key so Terraform can enable encryption and DynamoDB and Neptune can establish their resource grants. Application roles receive the same key-scoped permissions from this stack only through DynamoDB (`kms:ViaService`), and the Instances capacity provider operator role gets `kms:Decrypt`, `kms:DescribeKey`, `kms:GenerateDataKeyWithoutPlaintext`, `kms:ReEncrypt*` and `kms:CreateGrant` only through EC2, with `kms:CreateGrant` additionally restricted by `kms:GrantIsForAWSResource`; with Instances enabled, the managed environments status role also gets `kms:DescribeKey` on the key, which creating a capacity provider checks. With `kms_key_arn` empty, Instances volumes follow the account's EBS encryption settings; see [managed environments](../using-the-platform/managed-environments.md) for the permissions that adds. For a cross-account key policy that does not delegate to account IAM, directly authorize both the deployment principal and the generated application role ARNs.
