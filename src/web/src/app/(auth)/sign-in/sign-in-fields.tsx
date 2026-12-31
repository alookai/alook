import { auth_email_placeholder } from "#paraglide/messages/auth_email_placeholder"
import { auth_error_turnstile_failed } from "#paraglide/messages/auth_error_turnstile_failed"
import { auth_mobile_use_code_cta } from "#paraglide/messages/auth_mobile_use_code_cta"
import { auth_qr_use_phone_cta } from "#paraglide/messages/auth_qr_use_phone_cta"
import { auth_step_connect_ai } from "#paraglide/messages/auth_step_connect_ai"
import { auth_step_create_room } from "#paraglide/messages/auth_step_create_room"
import { auth_step_invite_chat } from "#paraglide/messages/auth_step_invite_chat"
import { auth_steps_aria } from "#paraglide/messages/auth_steps_aria"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_email } from "#paraglide/messages/common_email"
import { Fragment, lazy, Suspense, type ComponentProps, type RefObject } from "react"
import { ArrowRight, KeyRound, QrCode } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Kbd } from "@/components/ui/kbd"
import { publicTid } from "@/lib/public-testids"
import { cn } from "@/lib/utils"
import type { SignInMobileCode } from "./sign-in-mobile-code"
import type { SignInOtpField } from "./sign-in-otp-field"
import type { SignInPhoneQr } from "./sign-in-phone-qr"
import stepsStyles from "./sign-in-steps.module.css"

const loadSignInOtpField = () =>
  import("./sign-in-otp-field").then((module) => ({
    default: module.SignInOtpField,
  }))

const LazyOtpField = lazy(loadSignInOtpField)

const loadSignInMobileCode = () =>
  import("./sign-in-mobile-code").then((module) => ({
    default: module.SignInMobileCode,
  }))

const LazyMobileCode = lazy(loadSignInMobileCode)

const loadSignInPhoneQr = () =>
  import("./sign-in-phone-qr").then((module) => ({
    default: module.SignInPhoneQr,
  }))

const LazyPhoneQr = lazy(loadSignInPhoneQr)

export function preloadSignInOtpField(): void {
  void loadSignInOtpField().catch(() => {})
}

function preloadSignInMobileCode(): void {
  void loadSignInMobileCode().catch(() => {})
}

function preloadSignInPhoneQr(): void {
  void loadSignInPhoneQr().catch(() => {})
}

export function LazySignInMobileCode(props: ComponentProps<typeof SignInMobileCode>) {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-(--app-auth-available-height) w-full shrink-0 sm:min-h-124" />
      }
    >
      <LazyMobileCode {...props} />
    </Suspense>
  )
}

export function LazySignInPhoneQr(props: ComponentProps<typeof SignInPhoneQr>) {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-(--app-auth-available-height) w-full shrink-0 sm:min-h-124" />
      }
    >
      <LazyPhoneQr {...props} />
    </Suspense>
  )
}

export function SignInSecondaryTrigger({
  isMobilePlatform,
  disabled,
  onOpenMobileCode,
  onOpenPhoneQr,
}: {
  isMobilePlatform: boolean
  disabled: boolean
  onOpenMobileCode: () => void
  onOpenPhoneQr: () => void
}) {
  const handlePreload = isMobilePlatform ? preloadSignInMobileCode : preloadSignInPhoneQr
  const handleClick = () => {
    handlePreload()
    if (isMobilePlatform) onOpenMobileCode()
    else onOpenPhoneQr()
  }

  return (
    <Button
      variant="outline"
      size="lg"
      type="button"
      disabled={disabled}
      data-testid={isMobilePlatform ? publicTid.signInMobileCodeOpen : publicTid.signInPhoneQrOpen}
      className="h-11 w-full justify-start px-4 text-sm font-medium"
      onPointerEnter={handlePreload}
      onFocus={handlePreload}
      onClick={handleClick}
    >
      <span className="flex items-center gap-2">
        <span className="grid h-9 w-6 place-items-center">
          {isMobilePlatform
            ? <KeyRound className="size-4" aria-hidden />
            : <QrCode className="size-4" aria-hidden />}
        </span>
        {isMobilePlatform ? auth_mobile_use_code_cta() : auth_qr_use_phone_cta()}
      </span>
    </Button>
  )
}

const SIGN_IN_STEPS = [
  { step: "1", getLabel: auth_step_create_room },
  { step: "2", getLabel: auth_step_connect_ai },
  { step: "3", getLabel: auth_step_invite_chat },
] as const

export function SignInSteps() {
  return (
    <div className={stepsStyles.root}>
      <ol
        aria-label={auth_steps_aria()}
        className={cn(stepsStyles.list, "text-xs text-muted-foreground")}
      >
        {SIGN_IN_STEPS.map((item, index) => (
          <Fragment key={item.step}>
            {index > 0 ? (
              <li aria-hidden="true" className={cn(stepsStyles.arrow, "text-muted-foreground/50")}>
                <ArrowRight className="size-3" />
              </li>
            ) : null}
            <li className={stepsStyles.step}>
              <Kbd className="h-5 min-w-5 px-1.5 font-mono text-xs font-semibold text-foreground">
                {item.step}
              </Kbd>
              <span className="font-medium text-foreground">{item.getLabel()}</span>
            </li>
          </Fragment>
        ))}
      </ol>
    </div>
  )
}

export function TurnstileSlot({ containerRef, interactive, failed, onRetry, testId, className }: {
  containerRef: RefObject<HTMLDivElement | null>
  interactive: boolean
  failed: boolean
  onRetry: () => void
  testId: string
  className: string
}) {
  return (
    <div className={interactive || failed ? className : undefined}>
      <div ref={containerRef} data-testid={testId} className={cn("w-full", interactive && "min-h-16.25")} />
      {failed ? (
        <div className={cn("flex items-center justify-between gap-2", interactive && "mt-1")}>
          <FieldError>{auth_error_turnstile_failed()}</FieldError>
          <Button variant="ghost" size="sm" type="button" className="h-7 shrink-0 px-2 text-xs" onClick={onRetry}>
            {common_action_retry()}
          </Button>
        </div>
      ) : null}
    </div>
  )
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
        {common_email()}
      </FieldLabel>
      <Input
        id="email"
        name="email"
        type="email"
        autoComplete="email"
        placeholder={auth_email_placeholder()}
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
