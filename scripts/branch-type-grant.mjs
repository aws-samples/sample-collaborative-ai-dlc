// Names what the branch type classifier must be allowed to call in Amazon
// Bedrock: the inference profile the `haiku` alias resolves to, and the model
// behind it.
//
// Terraform runs this at plan time (terraform/modules/api/lambda/
// branch-type-classifier.tf, data "external"). The query arrives as JSON on
// stdin:
//   region   the region the classifier calls Bedrock in
//   aliases  the alias overrides of the deployment, as a JSON object
// and the result goes to stdout as {"profile_id", "model_id"}.
//
// The alias is resolved by the same code as in the classifier and in the agent
// runtime (lambda/shared/bedrock-models.js), so the permission and the call
// name the same profile. When the target has a form the model cannot be
// derived from (an inference profile ARN, a provider slash form, a model that
// is not Anthropic's), both values are empty: the plan does not fail, the
// classifier gets no model permission, and every new intent takes the branch
// type of its scope.
import { readFileSync } from 'node:fs';
import { modelAliasOverrides, modelGrantFor } from '../lambda/shared/bedrock-models.js';

const query = JSON.parse(readFileSync(0, 'utf8'));
if (typeof query.region !== 'string' || query.region === '') throw new Error('missing region');

const grant = modelGrantFor('haiku', {
  region: query.region,
  overrides: modelAliasOverrides(query.aliases),
});

process.stdout.write(
  JSON.stringify({ profile_id: grant?.profileId ?? '', model_id: grant?.modelId ?? '' }),
);
