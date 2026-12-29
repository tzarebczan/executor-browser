import { cn } from "../lib/utils.ts";

export interface SegmentedOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

export function SegmentedControl<T extends string>({
  name,
  ariaLabel,
  value,
  options,
  compact = false,
  disabled = false,
  onChange,
  className,
}: {
  readonly name: string;
  readonly ariaLabel: string;
  readonly value: T;
  readonly options: readonly SegmentedOption<T>[];
  readonly compact?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly onChange: (value: T) => void;
  readonly className?: string | undefined;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={cn(
        "flex w-full rounded-lg border border-border bg-muted p-0.5 has-focus-visible:ring-2 has-focus-visible:ring-ring",
        disabled && "opacity-60",
        className,
      )}
    >
      {options.map((option) => {
        const checked = option.value === value;
        return (
          <label
            key={option.value}
            className={cn(
              "relative flex flex-1 cursor-pointer items-center justify-center rounded-[6px] text-center select-none",
              compact ? "px-1.5 py-1.5 text-[11px]" : "px-2 py-2 text-xs",
              checked
                ? "bg-card font-medium text-foreground shadow-sm ring-1 ring-input"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={checked}
              disabled={disabled}
              onChange={() => {
                if (option.value !== value) onChange(option.value);
              }}
              className="sr-only"
            />
            <span>{option.label}</span>
          </label>
        );
      })}
    </div>
  );
}
