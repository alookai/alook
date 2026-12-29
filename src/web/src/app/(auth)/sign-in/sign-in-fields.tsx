import * as m from "#paraglide/messages"
import { lazy, Suspense, type ComponentProps } from "react"
import { Input } from "@/components/ui/input"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import type { SignInOtpField } from "./sign-in-otp-field"

const loadSignInOtpField = () =>
  import("./sign-in-otp-field").then((module) => ({
    default: module.SignInOtpField,
  }))

const LazyOtpField = lazy(loadSignInOtpField)

export function preloadSignInOtpField(): void {
  void loadSignInOtpField().catch(() => {})
}

export function LazySignInOtpField(props: ComponentProps<typeof SignInOtpField>) {
  return (
    <Suspense
      fallback={
        <div
          data-slot="sign-in-otp-field"
          className="mx-auto h-11 w-66 sm:h-10 sm:w-60"
        />
      }
    >
      <LazyOtpField {...props} />
    </Suspense>
  )
}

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
        {m.common_email()}
      </FieldLabel>
      <Input
        id="email"
        name="email"
        type="email"
        autoComplete="email"
        placeholder={m.auth_email_placeholder()}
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
