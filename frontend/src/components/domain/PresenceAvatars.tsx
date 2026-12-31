import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import type { AwarenessUser } from '@/hooks/useYjsDocument';
import { cn } from '@/lib/utils';
import { generateColor } from '@/utils/colors';

interface PresenceAvatarsProps {
  /** The other people in a shared document, keyed by their awareness client id. */
  users?: ReadonlyMap<number, AwarenessUser>;
  maxVisible?: number;
  className?: string;
}

const displayName = (user: AwarenessUser) => user.name || 'Anonymous';

/** Who else is here: one colored initial per person, named on hover or focus. */
export function PresenceAvatars({ users, maxVisible = 5, className }: PresenceAvatarsProps) {
  if (!users?.size) return null;

  const everyone = [...users];
  const visible = everyone.slice(0, maxVisible);
  const hiddenNames = everyone
    .slice(maxVisible)
    .map(([, user]) => displayName(user))
    .join(', ');

  return (
    <TooltipProvider delayDuration={200}>
      <div className={cn('flex shrink-0 items-center gap-1', className)}>
        {visible.map(([clientId, user]) => {
          const name = displayName(user);
          return (
            <PresenceAvatar
              key={clientId}
              label={name}
              text={name.charAt(0).toUpperCase()}
              className="font-medium text-white"
              color={user.color || generateColor(name)}
            />
          );
        })}
        {hiddenNames && (
          <PresenceAvatar
            label={hiddenNames}
            text={`+${everyone.length - maxVisible}`}
            className="bg-muted text-muted-foreground"
          />
        )}
      </div>
    </TooltipProvider>
  );
}

function PresenceAvatar({
  label,
  text,
  color,
  className,
}: {
  label: string;
  text: string;
  color?: string;
  className: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        aria-label={label}
        className="cursor-default rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Avatar className="h-5 w-5">
          <AvatarFallback
            className={cn('text-2xs', className)}
            style={color ? { backgroundColor: color } : undefined}
          >
            {text}
          </AvatarFallback>
        </Avatar>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs break-words">{label}</TooltipContent>
    </Tooltip>
  );
}
