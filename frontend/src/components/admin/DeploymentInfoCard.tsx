// Compact deployment context for the Platform Admin header, shown next to the
// page title on every tab: OAuth callback URLs (Source Control, Trackers) are
// built from the canonical hostname. Read-only — the hostname comes from the
// Terraform `app_domain` variable and changing it needs a redeploy; the full
// origin is exposed through the chip's title.

import { Globe } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { appOrigin } from '@/lib/appOrigin';

export function DeploymentChip() {
  const parts = [import.meta.env.VITE_ENVIRONMENT, import.meta.env.VITE_AWS_REGION].filter(
    (part): part is string => Boolean(part),
  );
  if (parts.length === 0) return null;
  return (
    <Badge
      variant="secondary"
      size="sm"
      title={`Deployment ${appOrigin()}`}
      className="font-medium text-muted-foreground"
    >
      <Globe aria-hidden="true" />
      <span>{parts.join(' · ')}</span>
    </Badge>
  );
}
