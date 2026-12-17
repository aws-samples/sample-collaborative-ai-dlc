export const DOWNSTREAM_EDGES = ['CONSUMES', 'DERIVED_FROM', 'CITES'];
export const CLOSURE_MAX_DEPTH = 12;
export const CLOSURE_MAX_NODES = 250;
const limitExceeded = () =>
  Object.assign(new Error('The complete downstream closure exceeds the requested bound'), {
    code: 'GRAPH_TRAVERSAL_LIMIT',
    statusCode: 413,
  });

export const collectDownstreamClosure = async ({
  neighborsOf,
  rootId,
  maxDepth = CLOSURE_MAX_DEPTH,
  maxNodes = CLOSURE_MAX_NODES,
  strictLimits = false,
}) => {
  const seen = new Set([rootId]);
  const out = [];
  const byId = new Map();
  let frontier = [rootId];
  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth += 1) {
    const next = [];
    for (const id of frontier) {
      const neighbors = await neighborsOf(id);
      for (const n of neighbors ?? []) {
        if (!n?.id) continue;
        if (seen.has(n.id)) {
          const existing = byId.get(n.id);
          if (existing) existing.via = [...new Set([...existing.via, ...(n.edges ?? [])])];
          continue;
        }
        seen.add(n.id);
        const row = { ...n, depth, via: [...new Set(n.edges ?? [])] };
        delete row.edges;
        byId.set(n.id, row);
        out.push(row);
        if (strictLimits && out.length > maxNodes) throw limitExceeded();
        if (!strictLimits && out.length >= maxNodes) return out;
        next.push(n.id);
      }
    }
    frontier = next;
  }
  if (strictLimits)
    for (const id of frontier)
      if ((await neighborsOf(id)).some((row) => row?.id && !seen.has(row.id)))
        throw limitExceeded();
  return out;
};
