import { useEffect, useState } from "react";
import { Minus, Plus } from "lucide-react";

interface NumericStepperProps {
  value: number;
  onChange: (next: number) => void;
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  suffix?: string;
  id?: string;
  ariaLabel?: string;
  disabled?: boolean;
  compact?: boolean;
}

function formatNumericValue(val: number, integer: boolean): string {
  if (!Number.isFinite(val)) return "";
  if (integer) return String(Math.round(val));
  const rounded = Math.round(val * 1000) / 1000;
  return String(rounded);
}

function clampAndRound(
  val: number,
  min: number | undefined,
  max: number | undefined,
  integer: boolean
): number {
  let next = integer ? Math.round(val) : Math.round(val * 1000) / 1000;
  if (min !== undefined && next < min) next = min;
  if (max !== undefined && next > max) next = max;
  return next;
}

/**
 * High-contrast custom numeric input with `- / +` steppers and local draft editing.
 * Prevents the controlled-input `0` / `012` bug when clearing digits and avoids
 * invisible OS-themed native `<input type="number">` spin arrows.
 */
export function NumericStepper({
  value,
  onChange,
  min,
  max,
  step = 1,
  integer = false,
  suffix,
  id,
  ariaLabel,
  disabled = false,
  compact = false,
}: NumericStepperProps) {
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState(() => formatNumericValue(value, integer));

  useEffect(() => {
    if (!focused) {
      setDraft(formatNumericValue(value, integer));
    }
  }, [value, integer, focused]);

  function commitRaw(raw: string) {
    const normalized = raw.trim().replace(",", ".");
    if (normalized === "" || normalized === "-" || normalized === ".") {
      const fallback = min !== undefined ? Math.max(0, min) : 0;
      const safe = clampAndRound(fallback, min, max, integer);
      onChange(safe);
      setDraft(formatNumericValue(safe, integer));
      return;
    }
    const parsed = Number(normalized);
    if (!Number.isFinite(parsed)) {
      setDraft(formatNumericValue(value, integer));
      return;
    }
    const clamped = clampAndRound(parsed, min, max, integer);
    onChange(clamped);
    setDraft(formatNumericValue(clamped, integer));
  }

  function applyStep(direction: -1 | 1) {
    if (disabled) return;
    const normalized = draft.trim().replace(",", ".");
    const base =
      focused && normalized !== "" && Number.isFinite(Number(normalized))
        ? Number(normalized)
        : value;
    const next = clampAndRound(base + direction * step, min, max, integer);
    onChange(next);
    setDraft(formatNumericValue(next, integer));
  }

  function handleTextChange(raw: string) {
    const allowNegative = min === undefined || min < 0;
    const pattern = integer
      ? allowNegative
        ? /^-?\d*$/
        : /^\d*$/
      : allowNegative
        ? /^-?\d*[.,]?\d*$/
        : /^\d*[.,]?\d*$/;

    if (!pattern.test(raw)) return;
    setDraft(raw);

    const normalized = raw.trim().replace(",", ".");
    if (
      normalized === "" ||
      normalized === "-" ||
      normalized.endsWith(".")
    ) {
      return;
    }
    const parsed = Number(normalized);
    if (!Number.isFinite(parsed)) return;
    if (min !== undefined && parsed < min) return;
    if (max !== undefined && parsed > max) return;
    onChange(integer ? Math.round(parsed) : Math.round(parsed * 1000) / 1000);
  }

  const atMin = min !== undefined && value <= min + 1e-9;
  const atMax = max !== undefined && value >= max - 1e-9;

  return (
    <div
      className={`stepper ${compact ? "stepper--compact" : ""} ${
        disabled ? "stepper--disabled" : ""
      }`}
    >
      <button
        type="button"
        className="stepper-btn"
        tabIndex={-1}
        disabled={disabled || atMin}
        aria-label={ariaLabel ? `Diminuisci ${ariaLabel}` : "Diminuisci"}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => applyStep(-1)}
      >
        <Minus size={compact ? 12 : 14} aria-hidden="true" />
      </button>

      <span className={`stepper-value ${suffix ? "stepper-value--unit" : ""}`}>
        <input
          id={id}
          type="text"
          inputMode={integer ? "numeric" : "decimal"}
          className="stepper-input measured"
          aria-label={ariaLabel}
          disabled={disabled}
          value={focused ? draft : formatNumericValue(value, integer)}
          onFocus={(e) => {
            setFocused(true);
            setDraft(formatNumericValue(value, integer));
            const target = e.currentTarget;
            window.requestAnimationFrame(() => target.select());
          }}
          onBlur={() => {
            setFocused(false);
            commitRaw(draft);
          }}
          onChange={(e) => handleTextChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp") {
              e.preventDefault();
              applyStep(1);
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              applyStep(-1);
            } else if (e.key === "Enter") {
              commitRaw(draft);
            }
          }}
        />
        {suffix && <span className="stepper-suffix">{suffix}</span>}
      </span>

      <button
        type="button"
        className="stepper-btn"
        tabIndex={-1}
        disabled={disabled || atMax}
        aria-label={ariaLabel ? `Aumenta ${ariaLabel}` : "Aumenta"}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => applyStep(1)}
      >
        <Plus size={compact ? 12 : 14} aria-hidden="true" />
      </button>
    </div>
  );
}
