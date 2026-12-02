import { useState, type RefObject } from "react";
import { useFetcher } from "react-router";

import { Field } from "./FieldGrid";
import { Secondary } from "./Type";
import { NOTIFICATION_CHOICES, type PreferenceKey } from "../lib/notifications/choices";
import { MY_ADDRESS_LABEL } from "../lib/settings/notification-input";
import { formatCount } from "../lib/format/display";
import { SPACE } from "../lib/ui/spacing";

type TestResult = { ok: boolean; message: string };

/**
 * Settings → Notifications → Your own emails (#820, PRD A-4.7 "per-user preferences").
 *
 * Part of the page's one form: its fields are `myEmail` and `mine.<choice>`, saved with
 * everything else. Shown only to a person the session token names, because a staff id is
 * what the choices are kept against.
 */
export function MyNotifications({
  mine,
  people,
  lastSent,
  error,
  formRef,
}: {
  mine: ({ email: string } & Record<PreferenceKey, boolean>) | null;
  /** How many people at the store have emails of their own, this one included. */
  people: number;
  /** The last email sent to this person's own address, as a sentence. */
  lastSent: string | null;
  error?: string;
  formRef: RefObject<HTMLFormElement | null>;
}) {
  const tester = useFetcher<TestResult>();
  const [note, setNote] = useState<string | null>(null);

  // To the saved address only, as the store's test (#1122): a test that reached an unsaved
  // address would prove nothing about where real emails go.
  const sendTest = () => {
    const typed = formRef.current ? String(new FormData(formRef.current).get("myEmail") ?? "").trim() : "";
    if (typed !== (mine?.email ?? "")) {
      setNote("Save first. A test goes to your saved address, and the one above has changed.");
      return;
    }
    setNote(null);
    tester.submit({ to: "mine" }, { method: "post", action: "/app/settings/email-check" });
  };
  const testing = tester.state !== "idle";
  const result: TestResult | null = note ? { ok: false, message: note } : !testing && tester.data ? tester.data : null;
  // Before anything is saved, the choices a store address starts with.
  const checked = (key: PreferenceKey) => (mine ? mine[key] : key !== "onCompletion" && key !== "weeklyDigest");

  return (
    <s-stack gap={SPACE.section}>
      <s-stack gap={SPACE.tight}>
        <s-text type="strong">Your own emails</s-text>
        <Secondary>
          Emails to you as well as the address above, with your own choice of which. Only you
          see or change these.
          {people > (mine ? 1 : 0)
            ? ` ${formatCount(people - (mine ? 1 : 0))} other ${people - (mine ? 1 : 0) === 1 ? "person here gets" : "people here get"} emails of their own.`
            : ""}
        </Secondary>
      </s-stack>

      <Field width="medium">
        <s-email-field
          name="myEmail"
          label={MY_ADDRESS_LABEL}
          placeholder="you@yourshop.com"
          value={mine?.email ?? ""}
          error={error}
          details="Leave blank to stop your own emails."
        />
      </Field>

      <s-stack gap={SPACE.tight}>
        <s-text>{mine ? `Your emails go to ${mine.email}.` : "You get no emails of your own."}</s-text>
        {lastSent ? <Secondary>{lastSent}</Secondary> : null}
      </s-stack>

      {mine ? (
        <s-stack direction="inline" gap={SPACE.item} alignItems="center">
          <s-button type="button" onClick={sendTest} loading={testing || undefined}>
            Send me a test email
          </s-button>
          {result ? <s-text tone={result.ok ? "success" : "critical"}>{result.message}</s-text> : null}
        </s-stack>
      ) : null}

      {NOTIFICATION_CHOICES.map((choice) => (
        <s-checkbox key={choice.key} name={`mine.${choice.key}`} label={choice.label} checked={checked(choice.key) || undefined} />
      ))}
    </s-stack>
  );
}
