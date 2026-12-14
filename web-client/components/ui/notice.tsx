import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

const noticeVariants = cva("flex items-start gap-2 rounded-card border px-3 py-2.5 text-ui", {
  variants: {
    tone: {
      info: "border-brand-border bg-brand-subtle",
      warning: "border-warning-border bg-warning-subtle",
      destructive: "border-destructive-border bg-destructive-subtle",
      // There is no success-border token (plan section 2.2 defines -border mixes for
      // brand, warning and destructive only); a success notice keeps a neutral edge.
      success: "border-border bg-success-subtle",
    },
  },
  defaultVariants: {
    tone: "info",
  },
})

function Notice({
  className,
  tone,
  icon,
  title,
  action,
  children,
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof noticeVariants> & {
    icon?: React.ReactNode
    title?: React.ReactNode
    action?: React.ReactNode
  }) {
  return (
    <div
      data-slot="notice"
      className={cn(noticeVariants({ tone }), className)}
      {...props}
    >
      {icon && (
        <span className="mt-0.5 shrink-0 [&>svg]:size-4" aria-hidden>
          {icon}
        </span>
      )}
      <div className="min-w-0 flex-1">
        {title && <div className="font-medium text-foreground">{title}</div>}
        {children && <div className="text-foreground">{children}</div>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  )
}

export { Notice, noticeVariants }