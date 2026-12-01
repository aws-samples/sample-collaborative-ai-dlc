// Attachment limits and committed-object keys shared by the intents Lambda,
// which writes them, and the runtime and engine-data, which read them back.
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5MB

// Creation inputs stay pinned. Human answers explicitly add versioned inputs.
export const executionAttachments = (meta) => [
  ...(Array.isArray(meta?.attachments) ? meta.attachments : []),
  ...(Array.isArray(meta?.answerAttachments) ? meta.answerAttachments : []),
];

// Only a current orchestrator that confirmed runtime support can enable gate files.
// A relaunch changes the owner, invalidating the previous run's confirmation.
export const supportsGateAttachments = (meta) =>
  Boolean(meta?.orchestratorRunId) && meta.gateAttachmentsRunId === meta.orchestratorRunId;

// Builds the immutable committed object's intent-scoped key.
export const attachmentCommittedKey = (intentId, attachmentId, extension) =>
  `intent-attachments/committed/${intentId}/${attachmentId}${extension}`;
