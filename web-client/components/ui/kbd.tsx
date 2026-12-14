import * as React from "react"
import { cn } from "@/lib/utils"

function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "inline-flex items-center rounded-sm border border-border px-1 text-meta",
        className
      )}
      {...props}
    />
  )
}

export { Kbd }