const PROJECTION_FIELDS = [
  'scope',
  'skipStageIds',
  'composedGrid',
  'policyScope',
  'strict',
  'intentSettings',
];
const META_FIELD_ALIASES = Object.freeze({ intentSettings: 'aidlcSettings' });

export const planProjectionOptions = (meta, overrides) => {
  const options = {};
  for (const field of PROJECTION_FIELDS) {
    if (Object.hasOwn(overrides, field)) {
      options[field] = overrides[field];
      continue;
    }
    const value = meta?.[META_FIELD_ALIASES[field] ?? field];
    if (value === undefined) continue;
    if (field === 'skipStageIds' && (!Array.isArray(value) || value.length === 0)) continue;
    if (field === 'composedGrid' && value == null) continue;
    if (field === 'policyScope' && value == null) continue;
    if (field === 'intentSettings' && value == null) continue;
    options[field] = value;
  }
  return options;
};
