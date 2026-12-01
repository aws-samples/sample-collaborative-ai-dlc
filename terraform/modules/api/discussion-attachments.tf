resource "aws_api_gateway_resource" "discussion_attachments" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.intent_discussion.id
  path_part   = "attachments"
}

resource "aws_api_gateway_resource" "discussion_attachment" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.discussion_attachments.id
  path_part   = "{attachmentId}"
}

resource "aws_api_gateway_resource" "discussion_attachment_commit" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.discussion_attachment.id
  path_part   = "commit"
}

resource "aws_api_gateway_resource" "discussion_attachment_download" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.discussion_attachment.id
  path_part   = "download"
}

resource "aws_api_gateway_resource" "discussion_artifact_references" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.intent_discussion.id
  path_part   = "artifact-references"
}

locals {
  discussion_attachment_resources = {
    files     = aws_api_gateway_resource.discussion_attachments.id
    file      = aws_api_gateway_resource.discussion_attachment.id
    commit    = aws_api_gateway_resource.discussion_attachment_commit.id
    download  = aws_api_gateway_resource.discussion_attachment_download.id
    artifacts = aws_api_gateway_resource.discussion_artifact_references.id
  }
}

module "cors_discussion_attachments" {
  for_each    = local.discussion_attachment_resources
  source      = "./cors"
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = each.value
}
