import { validate, preparsePolicySet, statefulIsAuthorized } from '@cedar-policy/cedar-wasm/nodejs';

// Validation depends only on the policy text and the schema. A warm Lambda
// reads the same stored policy for every request, so the last pair that passed
// is remembered instead of being validated again.
let validatedPolicies;
let validatedSchema;
export const validateCedarPolicies = (cedarPolicies, schema) => {
  if (typeof cedarPolicies !== 'string' || !cedarPolicies.trim())
    throw Object.assign(
      new Error(
        'This workflow version has no saved responsibilities policy. Publish a new version with default responsibilities in the workflow composer.',
      ),
      { statusCode: 422 },
    );
  if (cedarPolicies === validatedPolicies && schema === validatedSchema) return;
  const result = validate({ schema, policies: { staticPolicies: cedarPolicies } });
  if (result.type !== 'success' || result.validationErrors.length)
    throw Object.assign(new Error('Stored Cedar policies are invalid'), { statusCode: 422 });
  validatedPolicies = cedarPolicies;
  validatedSchema = schema;
};

// Cedar exposes no cache eviction API. Reuse one slot rather than retaining a
// new policy set for every workflow/version requested by a warm Lambda.
const preparedPolicySetId = 'stage-responsibilities';
let preparedPolicyText;
export const createCedarPolicyEvaluator = (cedarPolicies) => {
  if (typeof cedarPolicies !== 'string' || !cedarPolicies.trim())
    throw new Error('Cedar policy parsing failed');
  const prepare = () => {
    if (preparedPolicyText === cedarPolicies) return;
    preparedPolicyText = undefined;
    const result = preparsePolicySet(preparedPolicySetId, { staticPolicies: cedarPolicies });
    if (result.type !== 'success') throw new Error('Cedar policy parsing failed');
    preparedPolicyText = cedarPolicies;
  };
  prepare();
  return (request) => {
    // A different evaluator may have reused the slot since this one was created.
    prepare();
    const result = statefulIsAuthorized({ ...request, preparsedPolicySetId: preparedPolicySetId });
    if (result.type !== 'success' || result.response.diagnostics.errors.length)
      throw new Error('Cedar permission evaluation failed');
    return result.response.decision === 'allow';
  };
};

export const evaluateCedarPolicy = ({ cedarPolicies, ...request }) =>
  createCedarPolicyEvaluator(cedarPolicies)(request);
