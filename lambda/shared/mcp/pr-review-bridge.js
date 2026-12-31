import { activePrReview, reviewIdentityFromScope } from '../pr-review.js';

// No stage metrics, timeline events, graph mutations or intent state writes.
export const createPrReviewBridge = ({ store, scope }) => ({
  submitPrReview: async (result) => {
    await activePrReview(store, scope);
    return store.submitPrReview({
      ...reviewIdentityFromScope(scope),
      expectedRevision: scope.reviewRevision,
      result,
    });
  },
});
