import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildReport,
  classify,
  findStatements,
  needsReview,
  normalizeMarkdown,
  toMarkdown,
} from '../iam-least-privilege-report.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function only(text) {
  const statements = findStatements(text, 'x.tf');
  for (const s of statements) s.flags = classify(s);
  return statements;
}

test('finds jsonencode statements and flags an unexplained star resource', () => {
  const [statement] = only(`
resource "aws_iam_role_policy" "a" {
  policy = jsonencode({
    Statement = [{
      Effect   = "Allow"
      Action   = ["bedrock-agentcore:GetAgentRuntime"]
      Resource = "*"
    }]
  })
}`);
  assert.equal(statement.owner, 'resource "aws_iam_role_policy" "a"');
  assert.deepEqual(statement.flags, ['star-resource', 'unconditioned']);
  assert.equal(needsReview(statement), true);
});

test('unscopable actions and commented grants do not need review', () => {
  const [unscopable, commented] = only(`
resource "aws_iam_role_policy" "a" {
  policy = jsonencode({
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["ecr:GetAuthorizationToken"]
        Resource = "*"
      },
      {
        # ListThings is a list action and cannot be scoped.
        Effect   = "Allow"
        Action   = ["example:ListThings"]
        Resource = "*"
      },
    ]
  })
}`);
  assert.ok(unscopable.flags.includes('unscopable'));
  assert.equal(needsReview(unscopable), false);
  assert.match(commented.rationale, /cannot be scoped/);
  assert.equal(needsReview(commented), false);
});

test('a condition or a scoped resource clears the flags', () => {
  const statements = only(`
data "aws_iam_policy_document" "d" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["\${aws_s3_bucket.b.arn}/*"]
  }
  statement {
    actions   = ["ec2:DescribeNetworkInterfaces"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = ["eu-west-1"]
    }
  }
}`);
  assert.equal(statements.length, 2);
  assert.deepEqual(statements[0].flags, []);
  assert.equal(statements[0].effect, 'Allow');
  assert.ok(statements[1].hasCondition);
  assert.equal(needsReview(statements[1]), false);
});

test('resource policies are judged by their principal', () => {
  const [scoped, open] = only(`
resource "aws_kms_key" "k" {
  policy = jsonencode({
    Statement = [
      {
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::123456789012:root" }
        NotAction = ["kms:Sign"]
        Resource  = "*"
      },
      {
        Effect    = "Allow"
        Principal = "*"
        Action    = "kms:Decrypt"
        Resource  = "*"
      },
    ]
  })
}`);
  assert.deepEqual(scoped.flags, []);
  assert.deepEqual(open.flags, ['public-principal', 'unconditioned']);
});

test('an AWS principal of "*", alone or anywhere in a list, is public', () => {
  const statements = only(`
resource "aws_s3_bucket_policy" "b" {
  policy = jsonencode({
    Statement = [
      {
        Effect    = "Allow"
        Principal = { AWS = "*" }
        Action    = "s3:GetObject"
        Resource  = "arn:aws:s3:::b/*"
      },
      {
        Effect    = "Allow"
        Principal = { AWS = ["*"] }
        Action    = "s3:GetObject"
        Resource  = "arn:aws:s3:::b/*"
      },
      {
        Effect    = "Allow"
        Principal = { Service = "logging.s3.amazonaws.com" }
        Action    = "s3:PutObject"
        Resource  = "arn:aws:s3:::b/*"
      },
      {
        Effect    = "Allow"
        Principal = { AWS = ["arn:aws:iam::123456789012:root", "*"] }
        Action    = "s3:GetObject"
        Resource  = "arn:aws:s3:::b/*"
      },
    ]
  })
}`);
  assert.deepEqual(
    statements.map((statement) => statement.flags),
    [
      ['public-principal', 'unconditioned'],
      ['public-principal', 'unconditioned'],
      [],
      ['public-principal', 'unconditioned'],
    ],
  );
});

test('braces inside strings and interpolations do not break parsing', () => {
  const [statement] = only(`
locals {
  s = {
    Effect   = "Allow"
    Action   = ["logs:PutLogEvents"]
    Resource = "arn:aws:logs:\${var.region}:\${var.account}:log-group:{weird}*"
  }
}`);
  assert.deepEqual(statement.actions, ['logs:PutLogEvents']);
  assert.deepEqual(statement.flags, []);
});

test('the published page matches the generated report', () => {
  const page = readFileSync(join(root, 'docs/development/iam-least-privilege.md'), 'utf8');
  const generated = page.slice(
    page.indexOf('<!-- BEGIN GENERATED -->'),
    page.indexOf('<!-- END GENERATED -->'),
  );
  assert.ok(
    normalizeMarkdown(generated).includes(normalizeMarkdown(toMarkdown(buildReport()))),
    'run: node scripts/iam-least-privilege-report.mjs --write docs/development/iam-least-privilege.md',
  );
});
