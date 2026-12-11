#!/usr/bin/env node
// Least-privilege report for the IAM policies declared under terraform/.
//
// It reads the Terraform source, not a plan, so it runs offline and in CI with
// no AWS credentials. Every policy statement is found wherever it is written:
// `jsonencode({ Statement = [...] })` documents, `aws_iam_policy_document`
// `statement {}` blocks, and `policy_statements` maps passed to the Lambda
// module. Each Allow statement is classified:
//
//   star-resource   Resource is "*" (the action cannot be or is not scoped)
//   wildcard-action an action ends with "*" (for example "s3:*" or "logs:Get*")
//   unconditioned   one of the above with no Condition to narrow it
//   unscopable      every action of a star-resource statement is one that IAM
//                   cannot scope to a resource (see UNSCOPABLE_ACTIONS)
//
// Statements with a Principal belong to resource-based policies (key, bucket,
// queue policies). There "*" names the resource the policy is attached to, so
// they are reported apart and only a Principal of "*" without a Condition is
// flagged.
//
// Deny statements are listed separately: they are guardrails, not grants.
// Comments directly above a statement are quoted as the in-code rationale, so
// an exception that is already explained shows its explanation next to it.
//
// Usage:
//   node scripts/iam-least-privilege-report.mjs            # Markdown on stdout
//   node scripts/iam-least-privilege-report.mjs --json     # JSON on stdout
//   node scripts/iam-least-privilege-report.mjs --check    # exit 1 when a
//       statement needs review (see needsReview)
//   node scripts/iam-least-privilege-report.mjs --write <page.md>
//       replace the text between the page's GENERATED markers
//
// The source view cannot resolve variables or see policies AWS manages. For
// the rendered documents, validate a saved plan with IAM Access Analyzer; see
// docs/development/iam-least-privilege.md.

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Actions with no resource-level permissions: "*" is the only valid Resource.
// Keep this list to actions the Service Authorization Reference documents so;
// anything else with Resource "*" is a candidate for scoping.
export const UNSCOPABLE_ACTIONS = new Set([
  'bedrock:ListInferenceProfiles',
  'ecr:GetAuthorizationToken',
  'inspector2:ListCoverage',
  'inspector2:ListFindings',
  'logs:DescribeLogGroups',
  'pricing:GetProducts',
  'ssm:DescribeParameters',
  'sts:GetCallerIdentity',
]);

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const terraformRoot = join(repoRoot, 'terraform');

export function listTerraformFiles(dir) {
  const files = [];
  for (const name of readdirSync(dir).toSorted()) {
    if (name === '.terraform' || name === 'tests') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files.push(...listTerraformFiles(path));
    else if (name.endsWith('.tf') && !name.endsWith('_override.tf')) files.push(path);
  }
  return files;
}

// Split HCL text into a tree of brace-delimited nodes. Braces inside strings
// are ignored, except those of `${...}` interpolations, which nest like code.
export function parseBraces(text) {
  const root = { start: -1, end: text.length, children: [], parent: null };
  let node = root;
  // Stack of lexical modes: 'code', 'string', 'interp' (inside ${ }).
  const modes = ['code'];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const mode = modes[modes.length - 1];
    if (mode === 'string') {
      if (ch === '\\') i++;
      else if (ch === '"') modes.pop();
      else if (ch === '$' && text[i + 1] === '{') {
        modes.push('interp');
        i++;
      }
      continue;
    }
    if (ch === '#' || (ch === '/' && text[i + 1] === '/')) {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      i = close === -1 ? text.length : close + 1;
      continue;
    }
    if (ch === '"') modes.push('string');
    else if (ch === '{') {
      if (mode === 'interp') modes.push('interp');
      const child = { start: i, end: -1, children: [], parent: node };
      node.children.push(child);
      node = child;
    } else if (ch === '}') {
      if (mode === 'interp') {
        modes.pop();
        if (modes[modes.length - 1] === 'string') continue;
      }
      node.end = i;
      node = node.parent ?? root;
    }
  }
  return root;
}

// The node's own text, with the text of its child nodes blanked out, so a key
// match belongs to this object and not to a nested one.
function ownText(text, node) {
  let out = '';
  let cursor = node.start + 1;
  for (const child of node.children) {
    out += text.slice(cursor, child.start) + ' '.repeat(child.end - child.start + 1);
    cursor = child.end + 1;
  }
  return out + text.slice(cursor, node.end);
}

// Value of `key = ...` in an object's own text: a list, a string or a bare
// expression. Lists may span lines; the raw text is kept for expressions.
function valueOf(own, fullText, node, keys) {
  const re = new RegExp(`(?:^|[\\s,{])(${keys.join('|')})\\s*=\\s*`, 'm');
  const match = re.exec(own);
  if (!match) return null;
  const from = match.index + match[0].length;
  const absolute = node.start + 1 + from;
  if (fullText[absolute] === '[') {
    let depth = 0;
    let inString = false;
    for (let j = absolute; j < fullText.length; j++) {
      const ch = fullText[j];
      if (inString) {
        if (ch === '\\') j++;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '[') depth++;
      else if (ch === ']' && --depth === 0) return fullText.slice(absolute, j + 1);
    }
  }
  const line = fullText.slice(absolute).split('\n')[0];
  return line.replace(/\s*,?\s*$/, '');
}

function stringsIn(raw) {
  if (raw == null) return [];
  const literals = [...raw.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  if (literals.length > 0) return literals;
  return [raw.trim()];
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

// Header of the top-level block holding a node, for example
// `resource "aws_iam_role_policy" "lambda"` or `locals`.
function ownerOf(text, node) {
  let top = node;
  while (top.parent && top.parent.start !== -1) top = top.parent;
  const before = text.slice(0, top.start);
  const header = before.slice(before.lastIndexOf('\n', before.trimEnd().length - 1) + 1).trim();
  return header.replace(/\s+/g, ' ');
}

// Comment lines directly above the line that opens the statement.
function rationaleAbove(text, index) {
  const lines = text.slice(0, index).split('\n');
  lines.pop(); // the statement's own opening line
  const comments = [];
  while (lines.length > 0) {
    const line = lines.pop().trim();
    if (line.startsWith('#') || line.startsWith('//'))
      comments.unshift(line.replace(/^(#|\/\/)\s?/, ''));
    else break;
  }
  return comments.join(' ');
}

// Comment lines at the top of the statement's own body.
function leadingComments(text, node) {
  const comments = [];
  for (const raw of text.slice(node.start + 1, node.end).split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    if (line.startsWith('#') || line.startsWith('//'))
      comments.push(line.replace(/^(#|\/\/)\s?/, ''));
    else break;
  }
  return comments.join(' ');
}

// `"*"`, or a list that contains `"*"`: every AWS account.
function isWildcardValue(value) {
  const trimmed = value.trimStart();
  if (trimmed.startsWith('"*"')) return true;
  if (!trimmed.startsWith('[')) return false;
  return /"\*"/.test(trimmed.slice(0, trimmed.indexOf(']') + 1));
}

// Principal of a resource-based policy statement: `Principal = "*"`,
// `Principal = { AWS = "*" }` (or `["*"]`), any other `Principal = { ... }`,
// or a `principals {}` block of aws_iam_policy_document.
function principalOf(own, text, node) {
  const inline = /(?:^|\s)Principal\s*=\s*("\*"|\S)/m.exec(own);
  if (inline) {
    if (inline[1] === '"*"') return '*';
    const object = node.children.find((child) =>
      /(?:^|\s)Principal\s*=\s*$/.test(text.slice(node.start, child.start)),
    );
    if (!object) return 'scoped';
    const aws = /(?:^|[\s{,])AWS\s*=\s*/m.exec(ownText(text, object));
    if (!aws) return 'scoped';
    const valueStart = object.start + 1 + aws.index + aws[0].length;
    return isWildcardValue(text.slice(valueStart, object.end)) ? '*' : 'scoped';
  }
  const block = node.children.find((child) =>
    /principals\s*$/.test(text.slice(0, child.start).trimEnd()),
  );
  if (!block) return null;
  return /identifiers\s*=\s*\[\s*"\*"\s*\]/.test(text.slice(block.start, block.end))
    ? '*'
    : 'scoped';
}

export function findStatements(text, file) {
  const statements = [];
  const visit = (node) => {
    if (node.start !== -1) {
      const own = ownText(text, node);
      const actionsRaw = valueOf(own, text, node, [
        'Action',
        'actions',
        'NotAction',
        'not_actions',
      ]);
      const effectRaw = valueOf(own, text, node, ['Effect', 'effect']);
      if (
        actionsRaw != null &&
        (effectRaw != null ||
          /\bstatement\s*$/.test(text.slice(0, node.start).trimEnd()) ||
          /resources\s*=/.test(own))
      ) {
        const effect = stringsIn(effectRaw)[0] ?? 'Allow';
        const resourcesRaw = valueOf(own, text, node, [
          'Resource',
          'resources',
          'NotResource',
          'not_resources',
        ]);
        const hasCondition =
          /(?:^|\s)(Condition\s*=|condition\s*\{)/m.test(own) ||
          node.children.some((child) => /condition\s*$/.test(text.slice(0, child.start).trimEnd()));
        statements.push({
          file,
          line: lineOf(text, node.start),
          owner: ownerOf(text, node),
          effect: effect === 'Deny' ? 'Deny' : 'Allow',
          actions: stringsIn(actionsRaw),
          notAction: /NotAction|not_actions/.test(own),
          resources: stringsIn(resourcesRaw),
          hasCondition,
          principal: principalOf(own, text, node),
          rationale: [rationaleAbove(text, node.start), leadingComments(text, node)]
            .filter(Boolean)
            .join(' '),
        });
      }
    }
    node.children.forEach(visit);
  };
  visit(parseBraces(text));
  return statements;
}

export function findManagedPolicies(text, file) {
  return [...text.matchAll(/policy_arn\s*=\s*"[^"]*:iam::aws:policy\/([^"]+)"/g)].map((m) => ({
    file,
    line: lineOf(text, m.index),
    policy: m[1],
  }));
}

export function classify(statement) {
  if (statement.effect !== 'Allow') return [];
  if (statement.principal) {
    return statement.principal === '*' && !statement.hasCondition
      ? ['public-principal', 'unconditioned']
      : [];
  }
  const flags = [];
  if (statement.resources.includes('*')) flags.push('star-resource');
  if (statement.notAction || statement.actions.some((a) => a === '*' || /:[^"]*\*/.test(a)))
    flags.push('wildcard-action');
  if (flags.length > 0 && !statement.hasCondition) flags.push('unconditioned');
  if (
    flags.includes('star-resource') &&
    !flags.includes('wildcard-action') &&
    statement.actions.every((a) => UNSCOPABLE_ACTIONS.has(a))
  ) {
    flags.push('unscopable');
  }
  return flags;
}

// A finding needs a decision: a grant that could be narrower and that no
// comment in the code explains.
export function needsReview(statement) {
  const flags = statement.flags ?? [];
  return flags.includes('unconditioned') && !flags.includes('unscopable') && !statement.rationale;
}

export function buildReport(root = terraformRoot) {
  const statements = [];
  const managed = [];
  for (const path of listTerraformFiles(root)) {
    const text = readFileSync(path, 'utf8');
    const file = relative(repoRoot, path).split(sep).join('/');
    statements.push(...findStatements(text, file));
    managed.push(...findManagedPolicies(text, file));
  }
  for (const s of statements) s.flags = classify(s);
  return { statements, managed };
}

// Markdown with table padding and blank lines removed, so a page the formatter
// has re-aligned still compares equal to freshly generated text.
export function normalizeMarkdown(text) {
  return text
    .split('\n')
    .map((line) => {
      if (!line.trimStart().startsWith('|')) return line.trim();
      return line
        .trim()
        .split(/(?<!\\)\|/)
        .map((c) => c.trim().replace(/^:?-+:?$/, (d) => (d.endsWith(':') ? '--:' : '---')))
        .join('|');
    })
    .filter(Boolean)
    .join('\n');
}

function cell(value) {
  return String(value).replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

export function toMarkdown({ statements, managed }) {
  const allows = statements.filter((s) => s.effect === 'Allow' && !s.principal);
  const resourcePolicies = statements.filter((s) => s.principal);
  const denies = statements.filter((s) => s.effect === 'Deny' && !s.principal);
  const flagged = allows.filter((s) => s.flags.length > 0);
  const unexplained = statements.filter(needsReview);
  const out = [];
  out.push('<!-- Generated by scripts/iam-least-privilege-report.mjs. Do not edit by hand. -->');
  out.push('');
  out.push('| Measure | Count |');
  out.push('| --- | ---: |');
  out.push(`| Policy statements found | ${statements.length} |`);
  out.push(`| Identity-based Allow statements | ${allows.length} |`);
  out.push(
    `| Allow statements with \`Resource = "*"\` | ${allows.filter((s) => s.flags.includes('star-resource')).length} |`,
  );
  out.push(
    `| Allow statements with a wildcard action | ${allows.filter((s) => s.flags.includes('wildcard-action')).length} |`,
  );
  out.push(
    `| ...of which only actions IAM cannot scope | ${allows.filter((s) => s.flags.includes('unscopable')).length} |`,
  );
  out.push(
    `| Flagged Allow statements with no Condition | ${flagged.filter((s) => s.flags.includes('unconditioned')).length} |`,
  );
  out.push(
    `| **Needing review** (scopable, unconditioned, no rationale comment) | **${unexplained.length}** |`,
  );
  out.push(
    `| Resource-based policy statements (key, bucket, queue policies) | ${resourcePolicies.length} |`,
  );
  out.push(
    `| ...with a \`"*"\` principal and no Condition | ${resourcePolicies.filter((s) => s.flags.includes('public-principal')).length} |`,
  );
  out.push(`| Identity-based Deny guardrail statements | ${denies.length} |`);
  out.push(`| AWS managed policy attachments | ${managed.length} |`);
  out.push('');
  out.push('### Flagged Allow statements');
  out.push('');
  out.push('| Location | Owner | Actions | Resource | Flags | Review | Rationale in code |');
  out.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const s of [...flagged, ...resourcePolicies.filter((r) => r.flags.length > 0)]) {
    out.push(
      `| \`${s.file}:${s.line}\` | \`${cell(s.owner)}\` | ${cell(s.actions.map((a) => `\`${a}\``).join(', '))} | ${cell(s.resources.map((r) => `\`${r}\``).join(', '))} | ${s.flags.join(', ')} | ${needsReview(s) ? '**yes**' : 'no'} | ${cell(s.rationale || '—')} |`,
    );
  }
  out.push('');
  out.push('### AWS managed policies');
  out.push('');
  out.push('| Location | Policy |');
  out.push('| --- | --- |');
  for (const m of managed) out.push(`| \`${m.file}:${m.line}\` | \`${m.policy}\` |`);
  out.push('');
  out.push('### Deny guardrails');
  out.push('');
  out.push('| Location | Owner | Actions |');
  out.push('| --- | --- | --- |');
  for (const s of denies)
    out.push(
      `| \`${s.file}:${s.line}\` | \`${cell(s.owner)}\` | ${cell(s.actions.map((a) => `\`${a}\``).join(', '))} |`,
    );
  out.push('');
  return out.join('\n');
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const report = buildReport();
  const writeIndex = process.argv.indexOf('--write');
  if (writeIndex !== -1) {
    const target = process.argv[writeIndex + 1];
    const page = readFileSync(target, 'utf8');
    const begin = '<!-- BEGIN GENERATED -->';
    const end = '<!-- END GENERATED -->';
    if (!page.includes(begin) || !page.includes(end)) {
      console.error(`${target} has no ${begin} ... ${end} markers`);
      process.exit(2);
    }
    const before = page.slice(0, page.indexOf(begin) + begin.length);
    writeFileSync(target, `${before}\n\n${toMarkdown(report)}\n${page.slice(page.indexOf(end))}`);
  } else if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(toMarkdown(report));
  }
  if (process.argv.includes('--check')) {
    const unexplained = report.statements.filter(needsReview);
    if (unexplained.length > 0) {
      for (const s of unexplained)
        console.error(
          `${s.file}:${s.line} ${s.owner}: ${s.flags.join(', ')} with no rationale comment`,
        );
      process.exit(1);
    }
  }
}
