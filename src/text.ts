/** Small text helpers shared by the audio layer and the tool handlers. */

/**
 * Shorten `text` to at most `max` characters for display. An ellipsis is
 * appended only when something was actually cut off.
 */
export function preview(text: string, max = 50): string {
  const chars = Array.from(text); // split by code point so surrogate pairs stay intact
  if (chars.length <= max) return text;
  return `${chars.slice(0, max).join("")}...`;
}

/** Human-readable message for any thrown value, without a stack trace. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : "Unknown error";
}

/** Destination for diagnostics. stdout is reserved for the MCP protocol, so this is stderr. */
export type Logger = (message: string) => void;

export const logToStderr: Logger = (message) => {
  console.error(message);
};
