import { Input } from "@/components/ui/input"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"

export function SignInEmailField({
  email,
  error,
  onChange,
  onFocus,
}: {
  email: string
  error?: string
  onChange: React.ChangeEventHandler<HTMLInputElement>
  onFocus?: React.FocusEventHandler<HTMLInputElement>
}) {
  return (
    <Field data-invalid={!!error}>
      <FieldLabel htmlFor="email" className="sr-only">
        Email
      </FieldLabel>
      <Input
        id="email"
        name="email"
        type="email"
        autoComplete="email"
        placeholder="you@example.com"
        className="h-11 px-4"
        value={email}
        onChange={onChange}
        onFocus={onFocus}
        aria-invalid={!!error}
        aria-describedby={error ? "sign-in-email-error" : undefined}
        required
      />
      {error && <FieldError id="sign-in-email-error">{error}</FieldError>}
    </Field>
  )
}
