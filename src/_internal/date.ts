/** A date that went through JSON, or not. */
export const parseDate = (value: string | Date | null) => (value === null ? null : new Date(value));
