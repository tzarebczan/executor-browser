import { LoaderCircleIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type * as React from "react";
import { cn } from "../lib/utils.ts";

export function Spinner({
  className,
  strokeWidth = 2,
  ...props
}: Omit<React.ComponentProps<typeof HugeiconsIcon>, "icon">) {
  return (
    <HugeiconsIcon
      icon={LoaderCircleIcon}
      strokeWidth={strokeWidth}
      role="status"
      aria-label="Loading"
      className={cn("size-3.5 animate-spin", className)}
      {...props}
    />
  );
}
