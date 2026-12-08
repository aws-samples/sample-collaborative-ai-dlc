import type { TrackerIssue } from '@/services/trackers';

// Only nest under parents we have actually loaded. Filtered results and pages
// can contain a child without its parent; that child must remain selectable.
export function trackerIssueTree(issues: TrackerIssue[]) {
  const byId = new Map(issues.map((issue) => [issue.resourceId, issue]));
  const parents = new Map<string, string>();
  const children = new Map<string, TrackerIssue[]>();
  const roots: TrackerIssue[] = [];

  for (const issue of byId.values()) {
    const parentId = issue.parent?.resourceId;
    if (!parentId || !byId.has(parentId)) continue;
    // A malformed provider relationship must not hide an entire cycle.
    let ancestor: string | undefined = parentId;
    while (ancestor && ancestor !== issue.resourceId) ancestor = parents.get(ancestor);
    if (!ancestor) parents.set(issue.resourceId, parentId);
  }

  for (const issue of byId.values()) {
    const parentId = parents.get(issue.resourceId);
    if (parentId) {
      const siblings = children.get(parentId) ?? [];
      siblings.push(issue);
      children.set(parentId, siblings);
    } else {
      roots.push(issue);
    }
  }
  return { roots, children };
}
