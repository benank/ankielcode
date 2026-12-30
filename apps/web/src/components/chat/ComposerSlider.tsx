import { cn } from "~/lib/utils";

export function ComposerSlider({
  min,
  max,
  value,
  fixed,
  disabled,
  label,
  valueText,
  onChange,
}: {
  min: number;
  max: number;
  value: number;
  fixed?: boolean;
  disabled?: boolean;
  label: string;
  valueText?: string | undefined;
  onChange: (value: number) => void;
}) {
  const last = max - min;
  const index = value - min;
  const position = fixed ? 1 : last > 0 ? index / last : 0;
  return (
    <div className={cn("relative h-9", fixed && "opacity-64")}>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-1/2 h-4 -translate-y-1/2 overflow-hidden rounded-full bg-foreground/20"
      >
        <div
          className="h-full origin-left bg-foreground transition-transform duration-125 ease-out motion-reduce:transition-none"
          style={{ transform: `scaleX(${position})` }}
        />
      </div>
      {last > 1 && last <= 12 ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-3 inset-y-0 flex items-center justify-between"
        >
          {Array.from({ length: last + 1 }, (_, step) => (
            <span
              key={step}
              className={cn("size-1 rounded-full bg-foreground/35", step <= index && "invisible")}
            />
          ))}
        </div>
      ) : null}
      {fixed ? null : (
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-3 top-1/2">
          <div
            className="transition-transform duration-125 ease-out motion-reduce:transition-none"
            style={{ transform: `translateX(${position * 100}%)` }}
          >
            <div className="absolute size-6 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground shadow-sm" />
          </div>
        </div>
      )}
      <input
        type="range"
        min={min}
        max={min + Math.max(1, last)}
        step={1}
        value={min + (fixed ? 1 : index)}
        disabled={disabled}
        aria-label={label}
        aria-valuetext={valueText}
        data-effort-slider
        className="absolute inset-0 block size-full cursor-pointer appearance-none rounded-full bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default [&::-webkit-slider-thumb]:size-6 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:bg-transparent [&::-moz-range-thumb]:size-6 [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-transparent"
        onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
      />
    </div>
  );
}
