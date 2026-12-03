mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_region" {
    defaults = { region = "us-east-1" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_availability_zones" {
    defaults = { names = ["us-east-1a", "us-east-1b"] }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/test-vpc-flow-logs-test" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:us-east-1:123456789012:log-group:/aws/vpc/test-flow-logs-test" }
  }
}

variables {
  project_name = "test"
  environment  = "test"
}

run "flow_logs_cover_all_traffic_when_enabled" {
  command = apply
  module {
    source = "./modules/networking"
  }
  variables {
    enable_vpc_flow_logs = true
  }

  assert {
    condition     = length(aws_flow_log.vpc) == 1 && aws_flow_log.vpc[0].traffic_type == "ALL"
    error_message = "An enabled flow log must cover all VPC traffic."
  }
  assert {
    condition = (
      aws_flow_log.vpc[0].vpc_id == aws_vpc.main[0].id &&
      aws_flow_log.vpc[0].log_destination == aws_cloudwatch_log_group.vpc_flow_logs[0].arn &&
      aws_flow_log.vpc[0].iam_role_arn == aws_iam_role.vpc_flow_logs[0].arn
    )
    error_message = "The flow log must cover the VPC and deliver to its own log group through its own role."
  }
  assert {
    condition     = aws_cloudwatch_log_group.vpc_flow_logs[0].retention_in_days == 7
    error_message = "Non-production flow logs must expire like the other log groups."
  }
  assert {
    condition = (
      jsondecode(aws_iam_role.vpc_flow_logs[0].assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == "123456789012" &&
      jsondecode(aws_iam_role.vpc_flow_logs[0].assume_role_policy).Statement[0].Condition.ArnLike["aws:SourceArn"] == "arn:aws:ec2:us-east-1:123456789012:vpc-flow-log/*"
    )
    error_message = "Only flow logs of this account may assume the delivery role."
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.vpc_flow_logs[0].policy).Statement[0].Resource == "${aws_cloudwatch_log_group.vpc_flow_logs[0].arn}:*"
    error_message = "Log delivery must be limited to the flow log group."
  }
  assert {
    condition = (
      length(jsondecode(aws_iam_role_policy.vpc_flow_logs[0].policy).Statement) == 2 &&
      jsondecode(aws_iam_role_policy.vpc_flow_logs[0].policy).Statement[1].Action == "logs:DescribeLogGroups" &&
      jsondecode(aws_iam_role_policy.vpc_flow_logs[0].policy).Statement[1].Resource == "arn:aws:logs:us-east-1:123456789012:log-group:*"
    )
    error_message = "Only DescribeLogGroups may reach beyond the flow log group, and only in this account and Region."
  }
  assert {
    condition     = aws_iam_role.vpc_flow_logs[0].path == "/" && aws_iam_role.vpc_flow_logs[0].permissions_boundary == null
    error_message = "Without overrides the delivery role uses the default path and no boundary."
  }
}

run "flow_logs_production_retention" {
  command = plan
  module {
    source = "./modules/networking"
  }
  variables {
    enable_vpc_flow_logs = true
    environment          = "prod"
  }

  assert {
    condition     = aws_cloudwatch_log_group.vpc_flow_logs[0].retention_in_days == 30
    error_message = "Production flow logs must keep 30 days."
  }
}

run "flow_logs_off_by_default" {
  command = plan
  module {
    source = "./modules/networking"
  }

  assert {
    condition = (
      length(aws_flow_log.vpc) == 0 &&
      length(aws_cloudwatch_log_group.vpc_flow_logs) == 0 &&
      length(aws_iam_role.vpc_flow_logs) == 0 &&
      length(aws_iam_role_policy.vpc_flow_logs) == 0
    )
    error_message = "Without the opt-in, no flow log resources may be created."
  }
}

run "flow_logs_role_follows_account_iam_requirements" {
  command = plan
  module {
    source = "./modules/networking"
  }
  variables {
    enable_vpc_flow_logs         = true
    iam_role_path                = "/org/product/"
    iam_permissions_boundary_arn = "arn:aws:iam::123456789012:policy/boundary"
  }

  assert {
    condition = (
      aws_iam_role.vpc_flow_logs[0].path == "/org/product/" &&
      aws_iam_role.vpc_flow_logs[0].permissions_boundary == "arn:aws:iam::123456789012:policy/boundary"
    )
    error_message = "The delivery role must use the configured path and permissions boundary."
  }
}
