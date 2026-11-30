/**
 * Build-time guard for the review sidecar. On Vercel or with NODE_ENV=production an empty or unreadable
 * sidecar would silently ship a Review with no work images or reviewer verdicts, so it throws and the
 * deploy fails. Local runs warn and continue with whatever was read.
 */
export function readSidecarChecked<T extends object>(
  build: () => T,
  env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = console.warn,
): T {
  const strict = Boolean(env.VERCEL) || env.NODE_ENV === "production";
  const problem = (message: string) => {
    if (strict) throw new Error(message);
    warn(`Review sidecar WARNING: ${message}`);
  };
  let sidecar = {} as T;
  try {
    sidecar = build();
  } catch (error) {
    problem(`could not read the repository (${error instanceof Error ? error.message : "unknown error"}). Review would have no work images.`);
  }
  if (Object.keys(sidecar).length === 0)
    problem("found zero entries under assets/ and state/review-feedback/. Review would have no work images or reviewer verdicts.");
  return sidecar;
}
