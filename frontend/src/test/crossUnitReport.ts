// A unit-lane reviewer's cross-unit report longer than the 4,000-character
// excerpt the timeline event carries, with its decisive correction at the end.
export const CROSS_UNIT_TAIL =
  'Required correction: the invoices unit must rename amountDue to amountOutstanding in the shared contract.';

export const CROSS_UNIT_PARAGRAPHS = [
  ...Array.from(
    { length: 40 },
    (_, index) =>
      `Finding ${index + 1}: the billing unit reads the shared invoice schema, which another unit owns, so this lane cannot change it.`,
  ),
  CROSS_UNIT_TAIL,
];

export const LONG_CROSS_UNIT_REPORT = CROSS_UNIT_PARAGRAPHS.join('\n\n');
