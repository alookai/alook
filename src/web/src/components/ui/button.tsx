import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-base leading-[1.4] font-medium whitespace-nowrap transition-[background-color,border-color,color,box-shadow,translate,scale,opacity] duration-150 ease-out outline-none select-none touch-manipulation active:not-aria-[haspopup]:scale-[0.97] active:duration-100 focus-visible:ring-3 focus-visible:ring-ring/25 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 motion-reduce:transform-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          "bg-primary bg-linear-to-b from-primary to-primary-hover text-primary-foreground shadow-primary hover:-translate-y-px hover:from-primary-hover hover:to-[#1E40AF] hover:shadow-primary-hover active:translate-y-0 active:shadow-primary dark:hover:to-primary dark:from-primary dark:to-[#2563EB]",
        unread:
          "bg-(--inbox-unread) text-(--inbox-unread-foreground) shadow-xs hover:brightness-105",
        outline:
          "border-border bg-surface-base text-foreground shadow-xs hover:border-border-strong hover:bg-surface-hover hover:shadow-sm active:border-border-strong aria-expanded:bg-surface-hover",
        secondary:
          "border-border bg-surface-base text-foreground shadow-xs hover:border-border-strong hover:bg-surface-hover hover:shadow-sm active:border-border-strong aria-expanded:bg-surface-hover",
        ghost:
          "bg-transparent text-muted-foreground hover:bg-primary/8 hover:text-primary aria-expanded:bg-primary/8 aria-expanded:text-primary",
        destructive:
          "bg-danger-tint text-destructive hover:bg-destructive hover:text-white hover:shadow-sm focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40",
        link: "text-primary underline-offset-4 hover:underline active:scale-100",
      },
      size: {
        default:
          "h-9 gap-2 px-5 has-data-[icon=inline-end]:pr-4 has-data-[icon=inline-start]:pl-4",
        xs: "h-6 gap-1 rounded-sm px-2 text-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1.5 px-3 text-sm has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-10 gap-2 px-5 has-data-[icon=inline-end]:pr-4 has-data-[icon=inline-start]:pl-4",
        icon: "size-8 hover:scale-105 [&_svg:not([class*='size-'])]:size-[18px]",
        "icon-xs":
          "size-6 rounded-sm [&_svg:not([class*='size-'])]:size-3",
        "icon-sm":
          "size-7 rounded-sm hover:scale-105",
        "icon-lg": "size-9 hover:scale-105 [&_svg:not([class*='size-'])]:size-[18px]",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      data-variant={variant ?? undefined}
      data-size={size ?? undefined}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
