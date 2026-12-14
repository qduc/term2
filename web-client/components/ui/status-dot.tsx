import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

const statusDotVariants = cva("inline-block size-1.5 shrink-0 rounded-full", {
  variants: {
    tone: {
      brand: "bg-brand",
      success: "bg-success",
      warning: "bg-warning",
      destructive: "bg-destructive",
      off: "bg-input",
    },
  },
  defaultVariants: {
    tone: "brand",
  },
})

function StatusDot({
  className,
  tone,
  pulse = false,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof statusDotVariants> & { pulse?: boolean }) {
  return (
    <span
      data-slot="status-dot"
      className={cn(statusDotVariants({ tone }), pulse && "t2-breathe", className)}
      {...props}
    />
  )
}

export { StatusDot, statusDotVariants }