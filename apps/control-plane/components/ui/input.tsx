import * as React from "react"
import { Input as InputPrimitive } from "@base-ui/react/input"

import { cn } from "../../lib/utils"

/**
 * `suppressHydrationWarning` is deliberate and scoped to inputs.
 *
 * Password managers and form-fillers inject attributes into form fields BEFORE React hydrates —
 * `data-sharkid`, `data-lpignore`, `data-1p-ignore`, and often a sibling custom element. The
 * server HTML cannot contain them, so React reports a mismatch on every page with a field, and
 * the warning names our component while the cause is an extension the user installed.
 *
 * The cost is real and worth stating: this hides genuine attribute mismatches on inputs too. It
 * is acceptable HERE because every input in this app is controlled — its value comes from React
 * state, not from server-rendered markup — so the class of bug being hidden is narrow, while the
 * noise being removed is constant and drowns out warnings that do matter.
 *
 * It does NOT suppress anything else: React scopes this to the element it is set on.
 */
function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <InputPrimitive
      suppressHydrationWarning
      type={type}
      data-slot="input"
      className={cn(
        "h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5 py-1 text-base transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40",
        className
      )}
      {...props}
    />
  )
}

export { Input }
