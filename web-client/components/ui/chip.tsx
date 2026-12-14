import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Slot } from "radix-ui"

const chipVariants = cva(
  "inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-meta font-medium",
  {
    variants: {
      variant: {
        default: "border-border",
        warning: "border-warning-border text-warning",
        brand: "border-brand-border text-brand-text",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function Chip({
  className,
  variant,
  asChild = false,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof chipVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "span"

  return (
    <Comp
      data-slot="chip"
      className={cn(chipVariants({ variant }), className)}
      {...props}
    />
  )
}

export { Chip, chipVariants }