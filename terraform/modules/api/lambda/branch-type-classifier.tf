# -----------------------------------------------------------------------------
# Branch type classifier (lambda/branch-type-classifier): chooses the
# Conventional Branch type of a new intent branch by asking a model once. It
# has no API route: the orchestrator invokes it in the step that names the
# branch, and IAM is the boundary (only the orchestrator role may invoke it).
#
# Its role holds two things and nothing else:
#   - reading committed intent attachments from the artifacts bucket;
#   - calling the model behind the `haiku` alias in Amazon Bedrock, through
#     the inference profile the alias resolves to.
# It has no permission on a table, on Neptune, on a secret or on a repository.
#
# The classifier always calls Amazon Bedrock with this role, also in
# installations where agents send inference to a Bedrock gateway or use a key.
# -----------------------------------------------------------------------------
resource "aws_iam_role" "branch_type_classifier" {
  path                 = var.iam_role_path
  permissions_boundary = var.iam_permissions_boundary_arn == "" ? null : var.iam_permissions_boundary_arn
  name                 = "${var.project_name}-branch-type-classifier-${var.environment}"
  assume_role_policy   = local.lambda_assume_role_policy
}

resource "aws_iam_role_policy_attachment" "branch_type_classifier_basic" {
  role       = aws_iam_role.branch_type_classifier.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy_attachment" "branch_type_classifier_vpc" {
  count = local.all_lambdas_in_vpc ? 1 : 0

  role       = aws_iam_role.branch_type_classifier.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

# What the `haiku` alias resolves to in this deployment, from the same code the
# classifier and the agent runtime resolve it with (lambda/shared/
# bedrock-models.js), so the permission and the call name the same profile.
# Both values are empty when the model cannot be derived from the target (an
# inference profile ARN, a model that is not Anthropic's). A script that fails
# fails the plan.
data "external" "branch_type_grant" {
  program = ["node", "${path.module}/../../../../scripts/branch-type-grant.mjs"]
  query = {
    region  = local.branch_type_bedrock_region
    aliases = jsonencode(var.bedrock_model_aliases)
  }
}

locals {
  branch_type_bedrock_region = coalesce(var.bedrock_region, data.aws_region.current.region)

  branch_type_profile_id = try(data.external.branch_type_grant.result.profile_id, "")
  branch_type_model_id   = try(data.external.branch_type_grant.result.model_id, "")
  branch_type_has_grant  = local.branch_type_profile_id != "" && local.branch_type_model_id != ""

  branch_type_profile_arn = "arn:${local.partition}:bedrock:${local.branch_type_bedrock_region}:${data.aws_caller_identity.current.account_id}:inference-profile/${local.branch_type_profile_id}"

  # Without a grant the role has no model permission: the call is refused, and
  # every new intent takes the branch type of its scope.
  branch_type_model_statements = [
    for statement in [
      {
        Effect   = "Allow"
        Action   = ["bedrock:InvokeModel"]
        Resource = [local.branch_type_profile_arn]
      },
      {
        # The profile routes the call to the model in one of its destination
        # regions (a geography, or no region for a global profile). The model
        # is callable through this profile only, never by its own id.
        Effect = "Allow"
        Action = ["bedrock:InvokeModel"]
        Resource = [
          "arn:${local.partition}:bedrock:*::foundation-model/${local.branch_type_model_id}",
          "arn:${local.partition}:bedrock:::foundation-model/${local.branch_type_model_id}",
        ]
        Condition = {
          StringEquals = { "bedrock:InferenceProfileArn" = local.branch_type_profile_arn }
        }
      },
    ] : statement if local.branch_type_has_grant
  ]
}

resource "aws_iam_role_policy" "branch_type_classifier" {
  name = "committed-attachments-read-and-branch-type-model"
  role = aws_iam_role.branch_type_classifier.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [
        {
          # Committed attachments only, read by key and version. Uploads that
          # no intent has committed stay out of reach.
          Effect   = "Allow"
          Action   = ["s3:GetObject", "s3:GetObjectVersion"]
          Resource = ["${var.artifacts_bucket_arn}/intent-attachments/committed/*"]
        },
      ],
      local.branch_type_model_statements,
    )
  })
}

locals {
  # No POWERTOOLS_LOGGER_LOG_EVENT: the event holds the title, the description
  # and the file names of an intent, and none of it may reach a log.
  branch_type_classifier_environment = merge(
    {
      POWERTOOLS_SDK_UA_APP_ID_DISABLED = "true"

      AWS_SDK_UA_APP_ID       = var.aws_sdk_ua_app_id
      POWERTOOLS_SERVICE_NAME = local.powertools_service_name
      POWERTOOLS_LOG_LEVEL    = var.powertools_log_level
      ARTIFACTS_BUCKET        = var.artifacts_bucket_name
      BEDROCK_REGION          = local.branch_type_bedrock_region
    },
    length(var.bedrock_model_aliases) > 0 ? {
      AIDLC_MODEL_ALIASES = jsonencode(var.bedrock_model_aliases)
    } : {},
  )
}

module "branch_type_classifier_package" {
  source     = "../../lambda-package"
  source_dir = "lambda/branch-type-classifier"
}

module "branch_type_classifier_lambda" {
  source  = "terraform-aws-modules/lambda/aws"
  version = "8.13.4"

  function_name = "${var.project_name}-branch-type-classifier-${var.environment}"
  description   = "Chooses the Conventional Branch type of a new intent branch with one model call"
  handler       = "index.handler"
  runtime       = "nodejs24.x"
  # Above the 20 s the orchestrator step waits: 5 s of reads and 15 s of model
  # call, and the step has given up before the function is stopped.
  timeout     = 25
  memory_size = 1024

  create_package         = false
  local_existing_package = module.branch_type_classifier_package.filename

  create_role = false
  lambda_role = aws_iam_role.branch_type_classifier.arn

  vpc_subnet_ids         = local.all_lambdas_in_vpc ? var.private_subnet_ids : null
  vpc_security_group_ids = local.all_lambdas_in_vpc ? [aws_security_group.lambda.id] : null

  environment_variables = local.branch_type_classifier_environment

  depends_on = [
    aws_iam_role_policy.branch_type_classifier,
    aws_iam_role_policy_attachment.branch_type_classifier_basic,
    aws_iam_role_policy_attachment.branch_type_classifier_vpc,
  ]

  cloudwatch_logs_retention_in_days = var.environment == "prod" ? 30 : 7
}
