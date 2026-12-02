import { useState } from "react";

import { Field, FieldGrid } from "../FieldGrid";
import { Secondary } from "../Type";
import { WEEKDAYS, type Recurrence, type Weekday } from "../../lib/scheduling/recurrence-rule";
import { SPACE } from "../../lib/ui/spacing";

const DAY_LABELS: Record<Weekday, string> = {
  MO: "Monday",
  TU: "Tuesday",
  WE: "Wednesday",
  TH: "Thursday",
  FR: "Friday",
  SA: "Saturday",
  SU: "Sunday",
};

/** The `repeat` field's value for a stored rule, or "" for none. */
export function repeatValue(rule: Recurrence | undefined): string {
  if (!rule) return "";
  return rule.freq === "WEEKLY" ? "weekly" : rule.freq === "MONTHLY" ? "monthly" : "interval";
}

/**
 * "Repeats" under a window's dates (#815): whether the sale typed above is the first of a
 * series, and how often it comes back. The window is each occurrence's times; these say which
 * days. Read by `recurrenceFromFields`, which refuses a rule that disagrees with the first sale.
 */
export function RepeatFields({ initial, disabled }: { initial?: Recurrence; disabled?: boolean }) {
  const [repeat, setRepeat] = useState(repeatValue(initial));

  return (
    <s-stack gap={SPACE.item}>
      <Field width="medium">
        <s-select
          name="repeat"
          label="Repeats"
          value={repeat}
          disabled={disabled || undefined}
          onChange={(event) => setRepeat(String(event.currentTarget.value))}
        >
          <s-option value="">Doesn&apos;t repeat</s-option>
          <s-option value="weekly">Every week</s-option>
          <s-option value="monthly">Every month, on the same day</s-option>
          <s-option value="interval">Every few days</s-option>
        </s-select>
      </Field>

      {repeat === "weekly" ? (
        <s-stack gap={SPACE.tight}>
          <Secondary>On these days, at the times above. The first sale&apos;s day is one of them.</Secondary>
          <s-stack direction="inline" gap={SPACE.item}>
            {WEEKDAYS.map((day) => (
              <s-checkbox
                key={day}
                name="repeatDay"
                value={day}
                label={DAY_LABELS[day]}
                checked={initial?.byDay?.includes(day) || undefined}
                disabled={disabled || undefined}
              />
            ))}
          </s-stack>
        </s-stack>
      ) : null}

      {repeat === "interval" ? (
        <Field width="short">
          <s-number-field
            name="repeatEvery"
            label="Every how many days"
            min={1}
            max={366}
            value={initial?.intervalDays ? String(initial.intervalDays) : "14"}
            disabled={disabled || undefined}
          />
        </Field>
      ) : null}

      {repeat ? (
        <FieldGrid>
          <s-date-field
            name="repeatUntil"
            label="Repeat until (optional)"
            value={initial?.until ?? ""}
            details="The last day a sale may start. Blank keeps repeating until you unschedule it."
            disabled={disabled || undefined}
          />
        </FieldGrid>
      ) : null}

      {repeat ? (
        <Secondary>
          Each sale starts and ends at the times above, on your store&apos;s clock, and ends before the next one
          starts. After each one ends, the campaign is scheduled for the next by itself. You can skip one from the
          campaign&apos;s page.
        </Secondary>
      ) : null}
    </s-stack>
  );
}
