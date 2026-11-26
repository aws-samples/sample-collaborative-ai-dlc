import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

export interface SettingsSectionOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export function SettingsSectionSelect({
  value,
  options,
  onValueChange,
  onOptionIntent,
  ariaLabel,
}: {
  value: string;
  options: readonly SettingsSectionOption[];
  onValueChange: (value: string) => void;
  /** An option was highlighted (pointer or arrow keys): warm that section. */
  onOptionIntent?: (value: string) => void;
  ariaLabel: string;
}) {
  return (
    <Select value={value} onValueChange={onValueChange}>
      <SelectTrigger aria-label={ariaLabel} className="w-full md:hidden">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem
            key={option.value}
            value={option.value}
            disabled={option.disabled}
            onFocus={onOptionIntent && (() => onOptionIntent(option.value))}
          >
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
