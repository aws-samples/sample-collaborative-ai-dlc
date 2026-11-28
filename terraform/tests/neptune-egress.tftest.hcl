mock_provider "aws" {}

variables {
  name_prefix        = "neptune-test"
  vpc_id             = "vpc-12345678"
  vpc_cidr           = "10.0.0.0/16"
  private_subnet_ids = ["subnet-11111111", "subnet-22222222"]
}

run "egress_stays_inside_the_vpc" {
  command = plan
  module {
    source = "./modules/data/neptune"
  }

  assert {
    condition     = length(aws_security_group.neptune.egress) == 1
    error_message = "The Neptune security group must have a single egress rule."
  }

  assert {
    condition = alltrue([
      for rule in aws_security_group.neptune.egress :
      toset(rule.cidr_blocks) == toset(["10.0.0.0/16"]) &&
      try(length(rule.ipv6_cidr_blocks), 0) == 0 &&
      try(length(rule.prefix_list_ids), 0) == 0 &&
      try(length(rule.security_groups), 0) == 0
    ])
    error_message = "Neptune egress must be limited to the VPC CIDR, with no other destination."
  }
}
