const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Accept only a real calendar date written YYYY-MM-DD. The date names folders and files, so anything else
 * (`../x`, `2026-13-40`, `2026-02-30`, trailing text) is refused before it reaches a path.
 */
export function parseNightDate(value: unknown): string {
  if (typeof value !== "string" || !DATE_SHAPE.test(value)) {
    throw new Error("Date must be a real calendar date written YYYY-MM-DD.");
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const parsed = new Date(Date.UTC(year, month - 1, day));
  const real = parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
  if (!real || year < 2000) throw new Error("Date must be a real calendar date written YYYY-MM-DD.");
  return value;
}

/** A PR number from outside (gh output, a tool call): a positive whole number, never text. */
export function parsePrNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("A PR number must be a positive whole number.");
  }
  return value;
}
