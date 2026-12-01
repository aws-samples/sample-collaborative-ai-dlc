export const parseScopes = (raw, normalize = (scope) => scope) =>
  new Set(
    String(raw || '')
      .split(/[\s,]+/)
      .map((scope) => scope.trim())
      .filter(Boolean)
      .map(normalize),
  );

export const missingConnectionScopes = (scope, oauth) => {
  const granted = parseScopes(scope, oauth?.normalizeScope);
  return (oauth?.requiredConnectionScopes ?? []).filter((s) => !granted.has(s));
};
