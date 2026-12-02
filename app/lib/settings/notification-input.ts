/**
 * Checking the notification address a merchant typed, before anything is saved (#1120).
 *
 * `parsePreferences` reads anything without an "@" as no address, which is right for a
 * value read back from storage and wrong for a save: "ops" was saved as nothing under
 * "Settings saved.", the field went on showing "ops" until a reload, and the merchant
 * believed emails were on. Two addresses with a comma between them were saved whole, and
 * every send was then refused by the mail provider, where nobody would see it.
 *
 * So, like the guardrails (#739), a save is refused with the field named, and nothing is
 * written.
 */

/** The field's label, shared by the field and its refusal. */
export const SEND_TO_LABEL = "Send to";

/** The label of a staff member's own address (#820), likewise. */
export const MY_ADDRESS_LABEL = "Your own address";

/**
 * One address: something, an "@", and a domain with a dot in it. Not RFC 5322 -- the mail
 * provider is the real judge -- but enough to refuse a typo, and anything that is several
 * addresses or a display name.
 */
const ONE_ADDRESS = /^[^\s@,;<>()"]+@[^\s@,;<>()"]+\.[^\s@,;<>()".]{2,}$/;

/** Several addresses, however they were separated. */
const SEVERAL = /[,;]|@.*@/;

/** A typed address: null for blank (notifications off), the address, or undefined when it is neither. */
export function notificationEmailFrom(value: FormDataEntryValue | null): string | null | undefined {
  const typed = typeof value === "string" ? value.trim() : "";
  if (typed === "") return null;
  return ONE_ADDRESS.test(typed) ? typed : undefined;
}

export interface NotificationInputProblem {
  field: "email" | "myEmail";
  message: string;
}

/**
 * What is wrong with the typed addresses -- the store's, and a staff member's own (#820) -- or
 * an empty list. A form without a field has nothing wrong with it.
 */
export function notificationInputProblems(read: (name: string) => FormDataEntryValue | null): NotificationInputProblem[] {
  return [
    problemWith(read("email"), "email", SEND_TO_LABEL, "turn emails off"),
    problemWith(read("myEmail"), "myEmail", MY_ADDRESS_LABEL, "stop your own emails"),
  ].filter((problem): problem is NotificationInputProblem => problem !== null);
}

function problemWith(
  value: FormDataEntryValue | null,
  field: NotificationInputProblem["field"],
  label: string,
  blankMeans: string,
): NotificationInputProblem | null {
  if (value === null || notificationEmailFrom(value) !== undefined) return null;

  const typed = String(value).trim();
  return {
    field,
    message: SEVERAL.test(typed)
      ? `${label} takes one address, and “${typed}” is more than one. Enter one, such as a shared inbox, or leave it blank to ${blankMeans}.`
      : `${label} must be an email address, such as ops@yourshop.com, or blank to ${blankMeans}. “${typed}” is not.`,
  };
}
