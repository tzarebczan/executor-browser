import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { cn } from "../lib/utils.ts";

const alertVariants = cva(
  "relative flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs leading-relaxed",
  {
    variants: {
      variant: {
        default: "border-border bg-muted text-foreground",
        warning: "border-warning/35 bg-warning-surface text-warning",
        destructive: "border-destructive/35 bg-destructive-surface text-destructive",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export function Alert({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot="alert"
      role="alert"
      className={cn(alertVariants({ variant }), className)}
      {...props}
    />
  );
}
