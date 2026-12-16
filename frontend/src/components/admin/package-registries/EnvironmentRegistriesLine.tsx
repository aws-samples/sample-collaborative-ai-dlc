// One read-only line naming the package registries of an environment, for
// everyone who can see the environment: name and tool family only. It shows
// nothing when the environment selects none, and nothing when the read fails,
// so the page around it never depends on it.

import { useEffect, useState } from 'react';
import {
  packageRegistriesService,
  type EnvironmentRegistrySummary,
} from '@/services/packageRegistries';
import { cn } from '@/lib/utils';
import { FAMILY_LABELS } from './registryText';

interface Props {
  environmentId: string | null | undefined;
  className?: string;
}

export function EnvironmentRegistriesLine({ environmentId, className }: Props) {
  const [registries, setRegistries] = useState<EnvironmentRegistrySummary[]>([]);

  useEffect(() => {
    setRegistries([]);
    if (!environmentId) return undefined;
    let active = true;
    packageRegistriesService
      .listForEnvironment(environmentId)
      .then((result) => {
        if (active) setRegistries(Array.isArray(result?.registries) ? result.registries : []);
      })
      .catch(() => {
        // Not published, retired or unreachable: the line stays hidden.
        if (active) setRegistries([]);
      });
    return () => {
      active = false;
    };
  }, [environmentId]);

  if (registries.length === 0) return null;
  return (
    <p
      className={cn('text-xs text-muted-foreground', className)}
      data-testid="environment-registries-line"
    >
      <span className="font-medium text-foreground">Package registries:</span>{' '}
      {registries
        .map(
          (registry) => `${registry.name} (${FAMILY_LABELS[registry.family] ?? registry.family})`,
        )
        .join(', ')}
    </p>
  );
}
