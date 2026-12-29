import { Cause, Exit, Option } from "effect";

export const errorOf = (exit: Exit.Exit<unknown, unknown>): unknown =>
  Exit.isFailure(exit) ? Option.getOrNull(Cause.findErrorOption(exit.cause)) : null;

/** What the background said went wrong, in its own words. */
export const failureText = (exit: Exit.Exit<unknown, unknown>): string => {
  const error = errorOf(exit);
  return error !== null && typeof error === "object" && "message" in error
    ? String(error.message)
    : "That did not work. Try again.";
};
