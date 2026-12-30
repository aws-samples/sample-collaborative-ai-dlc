# =============================================================================
# Partition-Aware Data Sources
# =============================================================================
data "aws_partition" "current" {}

# AWS-managed policy: HSTS, X-Content-Type-Options, X-Frame-Options
# (SAMEORIGIN), Referrer-Policy and X-XSS-Protection on every response.
data "aws_cloudfront_response_headers_policy" "security_headers" {
  name = "Managed-SecurityHeadersPolicy"
}

locals {
  dns_suffix = data.aws_partition.current.dns_suffix
}

resource "random_id" "bucket_suffix" {
  byte_length = 4
}

# S3 bucket for static website hosting
resource "aws_s3_bucket" "frontend" {
  bucket        = "${var.project_name}-${var.environment}-frontend-${random_id.bucket_suffix.hex}"
  force_destroy = var.environment != "prod"
}

resource "aws_s3_bucket_public_access_block" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "frontend" {
  bucket = aws_s3_bucket.frontend.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_logging" "frontend" {
  bucket        = aws_s3_bucket.frontend.id
  target_bucket = var.access_logs_bucket_name
  target_prefix = "s3/frontend/"
}

# Versioning keeps every overwritten or deleted object. Expire the older
# versions, the delete markers left without versions, and abandoned multipart
# uploads; current objects are not affected.
resource "aws_s3_bucket_lifecycle_configuration" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  rule {
    id     = "expire_noncurrent_versions"
    status = "Enabled"

    filter {}

    noncurrent_version_expiration {
      noncurrent_days = var.noncurrent_version_expiration_days
    }

    expiration {
      expired_object_delete_marker = true
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = var.abort_incomplete_multipart_upload_days
    }
  }

  depends_on = [aws_s3_bucket_versioning.frontend]
}

# CloudFront Origin Access Control
resource "aws_cloudfront_origin_access_control" "frontend" {
  name                              = "${var.project_name}-${var.environment}-frontend-oac"
  description                       = "OAC for ${var.project_name} frontend"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# CloudFront Function: SPA URI rewrite for the S3 origin only.
#
# Rewrites requests that look like SPA routes (no file extension, or trailing
# slash) to /index.html so the React app can handle client-side routing on
# hard reloads (e.g. /dashboard, /project/123).
#
# This replaces the previous distribution-level custom_error_response that
# mapped 403/404 -> /index.html. That config applied globally and rewrote
# legitimate API Gateway errors (e.g. expired Cognito token -> 403) to HTML,
# breaking fetch().json() on the client. See issue #186.
#
# Attached only to the default (S3) cache behavior, so /api/*, /yjs/*, and
# /ws behaviors are unaffected.
resource "aws_cloudfront_function" "spa_rewrite" {
  name    = "${var.project_name}-${var.environment}-spa-rewrite"
  runtime = "cloudfront-js-2.0"
  comment = "Rewrite SPA routes to /index.html for the S3 origin"
  publish = true
  code    = <<-EOT
    function handler(event) {
      var request = event.request;
      var uri = request.uri;

      if (uri.endsWith('/')) {
        request.uri = '/index.html';
      } else if (!uri.includes('.')) {
        request.uri = '/index.html';
      }

      return request;
    }
  EOT
}

# CloudFront VPC Origin for internal Yjs ALB
resource "aws_cloudfront_vpc_origin" "yjs_alb" {
  count = var.yjs_enabled ? 1 : 0

  vpc_origin_endpoint_config {
    name                   = "${var.project_name}-${var.environment}-yjs-vpc-origin"
    arn                    = var.yjs_alb_arn
    http_port              = 80
    https_port             = 443
    origin_protocol_policy = "http-only"

    origin_ssl_protocols {
      items    = ["TLSv1.2"]
      quantity = 1
    }
  }

  lifecycle {
    create_before_destroy = true
  }

  tags = {
    Name        = "${var.project_name}-${var.environment}-yjs-vpc-origin"
    Environment = var.environment
  }
}

# CloudFront Distribution
resource "aws_cloudfront_distribution" "frontend" {
  comment    = "${var.project_name} ${var.environment} application frontend"
  web_acl_id = var.web_acl_arn != "" ? var.web_acl_arn : null

  origin {
    domain_name              = aws_s3_bucket.frontend.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.frontend.id
    origin_id                = "S3-${aws_s3_bucket.frontend.bucket}"
  }

  # Yjs WebSocket origin (internal ALB via VPC Origin)
  dynamic "origin" {
    for_each = var.yjs_enabled ? [1] : []
    content {
      domain_name = var.yjs_alb_dns_name
      origin_id   = "yjs-alb"

      vpc_origin_config {
        vpc_origin_id = aws_cloudfront_vpc_origin.yjs_alb[0].id
      }
    }
  }

  # API Gateway origin — routes /api/* traffic through CloudFront.
  # Authentication is enforced by the Cognito authorizer on API Gateway.
  dynamic "origin" {
    for_each = var.api_gateway_domain_name != "" ? [1] : []
    content {
      domain_name = var.api_gateway_domain_name
      origin_id   = "api-gateway"
      origin_path = var.api_gateway_stage_path

      custom_origin_config {
        http_port              = 80
        https_port             = 443
        origin_protocol_policy = "https-only"
        origin_ssl_protocols   = ["TLSv1.2"]
      }

      custom_header {
        name  = "X-Origin-Verify"
        value = random_password.cloudfront_origin_secret.result
      }
    }
  }

  dynamic "origin" {
    for_each = var.websocket_domain_name != "" ? [1] : []
    content {
      domain_name = var.websocket_domain_name
      origin_id   = "websocket-apigw"

      custom_origin_config {
        http_port              = 80
        https_port             = 443
        origin_protocol_policy = "https-only"
        origin_ssl_protocols   = ["TLSv1.2"]
      }
    }
  }

  enabled             = true
  is_ipv6_enabled     = true
  default_root_object = "index.html"

  # Empty unless a custom domain is configured, in which case CloudFront also
  # answers on these hostnames. Every alias must be covered by the certificate
  # in var.acm_certificate_arn and must not be claimed by another distribution.
  aliases = var.aliases

  default_cache_behavior {
    allowed_methods        = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods         = ["GET", "HEAD"]
    target_origin_id       = "S3-${aws_s3_bucket.frontend.bucket}"
    compress               = true
    viewer_protocol_policy = "redirect-to-https"

    # The application shell must not be framed by another site, and the
    # browser must keep using HTTPS for this host.
    response_headers_policy_id = data.aws_cloudfront_response_headers_policy.security_headers.id

    # SPA URI rewrite — only applied to the S3 origin so API Gateway errors
    # (e.g. 403 on expired Cognito token) are not rewritten to HTML.
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.spa_rewrite.arn
    }

    forwarded_values {
      query_string = false
      cookies {
        forward = "none"
      }
    }

    min_ttl     = 0
    default_ttl = 3600
    max_ttl     = 86400
  }

  # Yjs WebSocket path behavior
  dynamic "ordered_cache_behavior" {
    for_each = var.yjs_enabled ? [1] : []
    content {
      path_pattern           = "/yjs/*"
      allowed_methods        = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
      cached_methods         = ["GET", "HEAD"]
      target_origin_id       = "yjs-alb"
      viewer_protocol_policy = "https-only"

      forwarded_values {
        query_string = true
        headers      = ["Origin", "Sec-WebSocket-Key", "Sec-WebSocket-Version", "Sec-WebSocket-Protocol", "Sec-WebSocket-Accept", "Sec-WebSocket-Extensions"]
        cookies {
          forward = "none"
        }
      }

      min_ttl     = 0
      default_ttl = 0
      max_ttl     = 0
    }
  }

  dynamic "ordered_cache_behavior" {
    for_each = var.websocket_domain_name != "" ? [1] : []
    content {
      path_pattern           = "/ws"
      allowed_methods        = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
      cached_methods         = ["GET", "HEAD"]
      target_origin_id       = "websocket-apigw"
      viewer_protocol_policy = "https-only"

      forwarded_values {
        query_string = true
        headers      = ["Origin", "Sec-WebSocket-Key", "Sec-WebSocket-Version", "Sec-WebSocket-Protocol", "Sec-WebSocket-Accept", "Sec-WebSocket-Extensions"]
        cookies {
          forward = "none"
        }
      }

      min_ttl     = 0
      default_ttl = 0
      max_ttl     = 0
    }
  }

  # API Gateway /api/* behavior — all REST API traffic (including the
  # GitHub OAuth callback) goes through CloudFront for single-domain
  # routing which eliminates browser CORS preflight requests.
  dynamic "ordered_cache_behavior" {
    for_each = var.api_gateway_domain_name != "" ? [1] : []
    content {
      path_pattern           = "/api/*"
      allowed_methods        = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
      cached_methods         = ["GET", "HEAD"]
      target_origin_id       = "api-gateway"
      viewer_protocol_policy = "https-only"
      compress               = true

      forwarded_values {
        query_string = true
        # The Slack headers carry the signature of a Slack interaction
        # (modules/api/routes.tf, /slack/interactions).
        headers = [
          "Authorization", "Content-Type", "Origin", "Accept",
          "X-Slack-Request-Timestamp", "X-Slack-Signature",
        ]
        cookies {
          forward = "none"
        }
      }

      min_ttl     = 0
      default_ttl = 0
      max_ttl     = 0
    }
  }

  # SPA routing is handled by the aws_cloudfront_function.spa_rewrite
  # function attached to the default cache behavior. We intentionally do NOT
  # set custom_error_response here: it applies distribution-wide and would
  # rewrite API Gateway 403/404 responses to /index.html (issue #186).

  logging_config {
    bucket          = var.access_logs_bucket_domain_name
    prefix          = "cloudfront/"
    include_cookies = false
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  # cloudfront_default_certificate and acm_certificate_arn are mutually
  # exclusive, so the unused attributes are nulled out rather than omitted.
  # The default certificate pins the viewer protocol to TLSv1; supplying an ACM
  # certificate is what allows minimum_protocol_version to be raised.
  viewer_certificate {
    cloudfront_default_certificate = var.acm_certificate_arn == "" ? true : null
    acm_certificate_arn            = var.acm_certificate_arn != "" ? var.acm_certificate_arn : null
    ssl_support_method             = var.acm_certificate_arn != "" ? "sni-only" : null
    minimum_protocol_version       = var.acm_certificate_arn != "" ? "TLSv1.2_2021" : null
  }

  tags = {
    Name        = "${var.project_name}-${var.environment}-frontend"
    Environment = var.environment
    Project     = var.project_name
  }
}

# S3 bucket policy: allow CloudFront access + deny non-TLS requests (CKV_AWS_93)
resource "aws_s3_bucket_policy" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowCloudFrontServicePrincipal"
        Effect = "Allow"
        Principal = {
          Service = "cloudfront.${local.dns_suffix}"
        }
        Action   = "s3:GetObject"
        Resource = "${aws_s3_bucket.frontend.arn}/*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = aws_cloudfront_distribution.frontend.arn
          }
        }
      },
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          aws_s3_bucket.frontend.arn,
          "${aws_s3_bucket.frontend.arn}/*",
        ]
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      }
    ]
  })
}
