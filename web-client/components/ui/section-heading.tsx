import * as React from "react"
import { cn } from "@/lib/utils"

function SectionHeading({
  className,
  label,
  description,
  ...props
}: React.ComponentProps<"h3"> & {
  label: React.ReactNode
  description?: React.ReactNode
}) {
  return (
    <h3
      data-slot="section-heading"
      className={cn(
        "text-meta font-medium tracking-wide text-muted-foreground uppercase",
        className
      )}
      {...props}
    >
      {label}
      {description && (
        <span className="ml-2 font-normal normal-case">{description}</span>
      )}
    </h3>
  )
}

export { SectionHeading }