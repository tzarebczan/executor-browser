/**
 * `DESK_ORIGINS`, for a build of your own: the Desks whose Google sign-ins may come back to them by
 * themselves (`src/implementation/sign-in-return.ts`), with commas between them. Without it that is off.
 * Each must be an exact HTTPS origin, so a mistake stops the build and never lets another site in.
 */
export function readDeskOrigins(value: string | undefined): readonly string[] {
  if (!value?.trim()) return [];
  const origins = value.split(",").map((one) => one.trim());
  for (const one of origins) {
    const exact = URL.canParse(one) && new URL(one).origin === one;
    if (!exact || !one.startsWith("https://") || one.includes("*")) {
      throw new Error(`DESK_ORIGINS: "${one}" is not an exact origin such as https://desk.example`);
    }
  }
  if (new Set(origins).size !== origins.length) throw new Error("DESK_ORIGINS names a Desk twice");
  return origins;
}
