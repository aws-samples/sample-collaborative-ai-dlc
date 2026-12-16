export const parseScopes = (raw, normalize = (scope) => scope) =>
  new Set(
    String(raw || '')
      .split(/[\s,]+/)
      .map((scope) => scope.trim())
      .filter(Boolean)
      .map(normalize),
  );

export const missingConnectionScopes = (scope, oauth, instance) => {
  const granted = parseScopes(scope, oauth?.normalizeScope);
  for (const s of granted) {
    for (const included of oauth?.impliedScopes?.[s] ?? []) granted.add(included);
  }
  return (
    oauth?.requiredConnectionScopesFor?.(instance) ??
    oauth?.requiredConnectionScopes ??
    []
  ).filter((s) => !granted.has(s));
};
