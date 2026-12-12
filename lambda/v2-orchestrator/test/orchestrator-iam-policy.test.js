import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const terraformPath = new URL('../../../terraform/modules/api/lambda/main.tf', import.meta.url);

describe('v2-orchestrator IAM role policy', () => {
  it('grants ConditionCheckItem on the process table so ownership fences can transact-write', async () => {
    // updateForRun, deleteWorkflowCheckpoint and finalizeUnitCompletion
    // (lambda/shared/v2-process-store.js) fence the run and the unit plan with
    // ConditionCheck entries inside TransactWriteItems. DynamoDB authorizes
    // each one as dynamodb:ConditionCheckItem; without it the transaction is
    // denied (not a conditional failure) and the intent ends FAILED.
    const terraform = await readFile(terraformPath, 'utf8');
    const orchestratorPolicy = terraform.match(
      /resource "aws_iam_role_policy" "v2_orchestrator" \{([\s\S]*?)^\}/m,
    )?.[1];
    expect(orchestratorPolicy).toBeTruthy();

    const processTableAction = orchestratorPolicy.match(
      /# v2 process table[\s\S]*?Action\s*=\s*\[([^\]]*)\]/,
    )?.[1];
    expect(processTableAction).toBeTruthy();
    expect(processTableAction).toContain('"dynamodb:ConditionCheckItem"');
  });

  it('lets the orchestrator read the native-execution flag, and tells it where the flag is', async () => {
    // The loop of a native intent reads the flag before every turn
    // (native.js). Without the grant or without the prefix the read fails or
    // is skipped, the flag counts as off, and no native intent runs a turn.
    const terraform = await readFile(terraformPath, 'utf8');
    const orchestratorPolicy = terraform.match(
      /resource "aws_iam_role_policy" "v2_orchestrator" \{([\s\S]*?)^\}/m,
    )?.[1];
    const flagStatement = orchestratorPolicy
      .split(/\n {6}\{\n/)
      .find((statement) => statement.includes('/native-execution"'));
    expect(flagStatement).toBeTruthy();
    expect(flagStatement).toMatch(/Action\s*=\s*\["ssm:GetParameter"\]/);
    // The one parameter, under the prefix of this deployment: no wildcard.
    expect(flagStatement).toContain(
      'parameter/${var.project_name}/${var.environment}/native-execution"]',
    );
    expect(flagStatement).not.toContain('*');

    const orchestratorLambda = terraform.match(
      /module "v2_orchestrator_lambda" \{([\s\S]*?)^\}/m,
    )?.[1];
    expect(orchestratorLambda).toMatch(
      /AGENT_SETTINGS_SSM_PREFIX\s*=\s*"\/\$\{var\.project_name\}\/\$\{var\.environment\}"/,
    );
  });
});
