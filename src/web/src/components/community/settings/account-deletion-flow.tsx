"use client"

import { auth_action_resend_code } from "#paraglide/messages/auth_action_resend_code"
import { auth_state_sending } from "#paraglide/messages/auth_state_sending"
import { common_action_back } from "#paraglide/messages/common_action_back"
import * as m from "#paraglide/messages"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import {
  community_settings_account_delete_deleting,
} from "#paraglide/messages/community_settings_account_delete_deleting"
import {
  community_settings_account_delete_resend_in,
} from "#paraglide/messages/community_settings_account_delete_resend_in"
import {
  community_settings_account_delete_send_in,
} from "#paraglide/messages/community_settings_account_delete_send_in"
import {
  community_settings_account_delete_sending_code,
} from "#paraglide/messages/community_settings_account_delete_sending_code"
import {
  legal_privacy_delete_step_2_send_code,
} from "#paraglide/messages/legal_privacy_delete_step_2_send_code"
import {
  legal_privacy_delete_step_delete_account,
} from "#paraglide/messages/legal_privacy_delete_step_delete_account"
import { community_settings_account_delete_code_aria } from "#paraglide/messages/community_settings_account_delete_code_aria"
import { community_settings_account_delete_code_dest } from "#paraglide/messages/community_settings_account_delete_code_dest"
import { community_settings_account_delete_code_sent } from "#paraglide/messages/community_settings_account_delete_code_sent"
import { community_settings_account_delete_code_title } from "#paraglide/messages/community_settings_account_delete_code_title"
import { community_settings_account_delete_desc } from "#paraglide/messages/community_settings_account_delete_desc"
import { community_settings_account_delete_irreversible } from "#paraglide/messages/community_settings_account_delete_irreversible"
import { community_settings_account_delete_title } from "#paraglide/messages/community_settings_account_delete_title"
import { useAtom, useCreateAtom, useCreateStore } from "@tanstack/react-store";
import { useEffect, useLayoutEffect, useRef } from "react"
import { MailWarning, Trash2 } from "@/components/icons/lucide"
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp"
import {
  ACCOUNT_DELETED_SIGN_IN_PATH,
  assertCommunityContractHeader,
  beginAccountDeletionAuthTransition,
  cancelAccountDeletionAuthTransition,
  getErrorMessage,
  redirectToSignIn,
  reportApiRequestFailure,
} from "@/lib/api/client"
import { webSdk } from "@/lib/alook-sdk"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"
import { communityRequestOptions, retireCommunityAccount } from "@/lib/community/account-cache-lifecycle"
import { mediaCache } from "@/lib/media-cache"
import { clearPersistedCache } from "@/lib/query-persister"
import { z } from "zod"
import { COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import {
  classifyApiError,
  parseCommunityReadError,
  parseRetryAfterSec,
  sanitizeApiErrorParams,
  sanitizeTraceId,
  type ApiErrorParams,
  type CommunityApiErrorPayload,
} from "@alook/sdk/errors"
import { BusinessSchemaMismatch } from "@/lib/business-schema-lifecycle"
import { ApiError, CommunityResourceError, isAbortError, type FeatureErrorMap } from "@/lib/errors"
import { parseRetryAfterSeconds } from "@/lib/retry-after"
import { tid } from "@/lib/community/testids"

type Step = "notice" | "code"

type Props = {
  email: string
  onCancel: () => void
  onDeleted: () => Promise<void>
}

const ACCOUNT_DELETION_CODE_PATH = "/api/community/users/me/account-deletion/code"
const ACCOUNT_DELETION_SUBMIT_PATH = "/api/community/users/me/account-deletion"

const ACCOUNT_DELETION_ERROR_MAP: FeatureErrorMap = {
  invalid_otp: () => m.community_settings_account_delete_err_invalid_otp(),
  otp_expired: () => m.community_settings_account_delete_err_otp_expired(),
  too_many_attempts: () => m.community_settings_account_delete_err_too_many_attempts(),
  rate_limited: () => m.community_settings_account_delete_err_rate_limited(),
  code_send_failed: () => m.community_settings_account_delete_err_send_failed(),
  account_deletion_failed: () => m.community_settings_account_delete_err_submit_failed(),
}

const AccountDeletionCodeReceiptSchema = z.strictObject({
  ok: z.literal(true),
  expires_in: z.number().int().nonnegative(),
  resend_after: z.number().int().nonnegative(),
})

async function classifyDeletionResponseError(
  response: Response,
  path: string,
  fallback: string,
  assertActive: () => void,
): Promise<string> {
  const isJson = (response.headers.get("content-type") ?? "").toLowerCase().includes("json")
  const traceId = sanitizeTraceId(
    response.headers.get("x-request-id") ?? response.headers.get("cf-ray"),
  )
  const retryAfterSec = parseRetryAfterSec(response.headers.get("retry-after"))

  if (response.headers.get(COMMUNITY_CONTRACT_HEADER) !== null) {
    try {
      assertCommunityContractHeader(response, path)
    } catch (err) {
      assertActive()
      if (isAbortError(err) || err instanceof BusinessSchemaMismatch) throw err
    }
  }

  let parsedJson = false
  let serverError: string | undefined
  let communityCode: CommunityApiErrorPayload["code"] | undefined
  let domainCode: string | undefined
  let params: ApiErrorParams | undefined
  let details: string[] | undefined

  if (isJson) {
    try {
      const raw: unknown = await response.json()
      assertActive()
      parsedJson = true
      if (raw && typeof raw === "object") {
        const rec = raw as Record<string, unknown>
        if (typeof rec.contractVersion === "number") {
          try {
            const community = parseCommunityReadError(raw, rec.contractVersion)
            serverError = community.message
            communityCode = community.code
            domainCode = community.domainCode
            params = community.params
            details = community.details
          } catch {
            // Fall through to flat JSON parsing below.
          }
        }
        if (serverError === undefined && communityCode === undefined) {
          if (typeof rec.error === "string") serverError = rec.error
          else if (typeof rec.message === "string") serverError = rec.message
          if (typeof rec.code === "string") domainCode = rec.code
          params = sanitizeApiErrorParams(rec.params)
        }
      }
    } catch (err) {
      assertActive()
      if (isAbortError(err)) throw err
    }
  }

  const classified = classifyApiError({
    status: response.status,
    isJson: parsedJson,
    serverError,
    communityCode,
    domainCode,
    params,
    details,
    traceId,
    retryAfterSec,
  })
  const apiError = new ApiError(classified.message, response.status, details, path, classified.meta)
  reportApiRequestFailure(apiError, { method: "POST", path })
  return getErrorMessage(apiError, fallback, ACCOUNT_DELETION_ERROR_MAP)
}

function classifyDeletionCaughtError(err: unknown, path: string, fallback: string): string {
  if (err instanceof ApiError) {
    reportApiRequestFailure(err, { method: "POST", path })
    return getErrorMessage(err, fallback, ACCOUNT_DELETION_ERROR_MAP)
  }
  if (err instanceof TypeError) {
    const classified = classifyApiError({ status: 0, isJson: false })
    const netErr = new ApiError(classified.message, 0, undefined, path, classified.meta)
    reportApiRequestFailure(netErr, { method: "POST", path })
    return getErrorMessage(netErr, fallback, ACCOUNT_DELETION_ERROR_MAP)
  }
  return getErrorMessage(err, fallback, ACCOUNT_DELETION_ERROR_MAP)
}

export function AccountDeletionFlow({ email, onCancel, onDeleted }: Props) {
  const [step, setStep] = useAtom(useCreateAtom<Step>("notice"))
  const [otp, setOtp] = useAtom(useCreateAtom(""))
  const [resendAfter, setResendAfter] = useAtom(useCreateAtom(0))
  const [error, setError] = useAtom(useCreateAtom(""))
  const titleRef = useRef<HTMLHeadingElement>(null)
  const otpRef = useRef<HTMLInputElement>(null)
  const errorRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (step === "code") otpRef.current?.focus()
    else titleRef.current?.focus()
  }, [step])

  useEffect(() => {
    if (!error) return
    if (step === "code") otpRef.current?.focus()
    else errorRef.current?.focus()
  }, [error, step])

  useEffect(() => {
    if (resendAfter <= 0) return
    const timer = window.setTimeout(() => {
      setResendAfter((seconds) => Math.max(0, seconds - 1))
    }, 1000)
    return () => window.clearTimeout(timer)
  }, [resendAfter, setResendAfter])

  const queryClient = useQueryClient()
  const registry = getCommunityDbRegistry(queryClient)
  const view = useCreateStore({ active: true, generation: 0 })
  const completed = useRef(false)
  const transition = useRef<ReturnType<typeof beginAccountDeletionAuthTransition> | undefined>(undefined)
  useLayoutEffect(() => {
    view.setState((state) => ({ ...state, active: true }))
    return () => {
      view.setState((state) => ({ active: false, generation: state.generation + 1 }))
      if (!completed.current && transition.current) cancelAccountDeletionAuthTransition(transition.current)
    }
  }, [view])
  const capture = () => {
    if (!registry?.accountId) throw new DOMException("Missing deletion account", "AbortError")
    const token = captureCommunityLiveSnapshotToken(queryClient), generation = view.get().generation
    const controller = new AbortController()
    const assertActive = () => {
      assertCommunityLiveSnapshotTokenCurrent(queryClient, token, controller.signal)
      const state = view.get()
      if (!state.active || state.generation !== generation) throw new DOMException("Retired deletion view", "AbortError")
    }
    assertActive()
    const abort = () => { try { assertActive() } catch { controller.abort() } }
    const viewSubscription = view.subscribe(abort), accountSubscription = registry.runtime.lifecycle.subscribe(abort)
    return { registry, accountId: registry.accountId, generation, controller, assertActive, options: communityRequestOptions(queryClient, token, controller.signal, assertActive), release: () => { viewSubscription.unsubscribe(); accountSubscription.unsubscribe() } }
  }
  const request = useMutation({
    mutationFn: async (
      { action, otp: code, source }: { action: "code" | "delete"; otp?: string; source: ReturnType<typeof capture> },
    ) => {
      source.assertActive()
      const response = action === "code"
        ? await webSdk.me.requestAccountDeletionCodeRaw({ signal: source.controller.signal })
        : await webSdk.me.deleteAccountRaw(code ?? "", { signal: source.controller.signal })
      if (action === "code" || !response.ok) source.assertActive()
      return response
    },
  })
  const sending = request.isPending && request.variables?.action === "code"
  const deleting = request.isPending && request.variables?.action === "delete"
  const sendCode = async () => {
    const source = capture()
    setError("")
    try {
      const response = await request.mutateAsync({ action: "code", source })
      source.assertActive()
      if (response.status === 401) { if (await source.options.onUnauthorized?.()) redirectToSignIn(source.registry.accountId); return }
      if (!response.ok) {
        const retryAfter = response.status === 429 ? parseRetryAfterSeconds(response.headers) : null
        const message = await classifyDeletionResponseError(
          response,
          ACCOUNT_DELETION_CODE_PATH,
          m.community_settings_account_delete_err_send_failed(),
          source.assertActive,
        )
        source.assertActive()
        if (retryAfter) setResendAfter(retryAfter)
        setError(message)
        return
      }
      assertCommunityContractHeader(response)
      let raw: unknown
      try {
        raw = await response.json()
        source.assertActive()
      } catch (err) {
        source.assertActive()
        if (isAbortError(err)) throw err
        throw new CommunityResourceError(err)
      }
      const parsed = AccountDeletionCodeReceiptSchema.safeParse(raw)
      if (!parsed.success) throw new CommunityResourceError(parsed.error)
      const body = parsed.data
      setOtp("")
      setResendAfter(body.resend_after)
      setStep("code")
    } catch (err) {
      if (isAbortError(err)) return
      try { source.assertActive() } catch { return }
      setError(
        classifyDeletionCaughtError(
          err,
          ACCOUNT_DELETION_CODE_PATH,
          m.community_settings_account_delete_err_send_failed(),
        ),
      )
    } finally { source.release() }
  }
  const deleteAccount = async () => {
    if (!/^\d{6}$/u.test(otp)) return
    const source = capture(), authGeneration = source.registry.authenticationView.get().generation
    const rootEligible = () => {
      const viewer = source.registry.sessionViewer()
      return source.registry.authenticationView.get().active && source.registry.authenticationView.get().generation === authGeneration && (viewer === undefined || viewer === null || viewer === source.registry.accountId)
    }
    setError("")
    const lease = beginAccountDeletionAuthTransition(source.accountId); transition.current = lease
    try {
      const response = await request.mutateAsync({ action: "delete", otp, source })
      if (!response.ok) {
        const message = await classifyDeletionResponseError(
          response,
          ACCOUNT_DELETION_SUBMIT_PATH,
          m.community_settings_account_delete_err_submit_failed(),
          source.assertActive,
        )
        source.assertActive()
        cancelAccountDeletionAuthTransition(lease)
        transition.current = undefined
        setOtp("")
        setError(message)
        return
      }
      let visible = true
      try { source.assertActive() } catch { visible = false }
      completed.current = true
      retireCommunityAccount(source.registry)
      await Promise.all([
        clearPersistedCache(source.registry.accountId).catch(() => undefined),
        mediaCache.clearAll(),
      ])
      if (!visible || !rootEligible()) {
        cancelAccountDeletionAuthTransition(lease)
        transition.current = undefined
        return
      }
      try { await onDeleted() } catch {}
      if (rootEligible()) globalThis.location.replace(response.status === 202 ? "/sign-in?account_deleted=pending" : ACCOUNT_DELETED_SIGN_IN_PATH)
    } catch (err) {
      cancelAccountDeletionAuthTransition(lease)
      transition.current = undefined
      if (isAbortError(err)) return
      try { source.assertActive() } catch { return }
      setOtp("")
      setError(
        classifyDeletionCaughtError(
          err,
          ACCOUNT_DELETION_SUBMIT_PATH,
          m.community_settings_account_delete_err_submit_failed(),
        ),
      )
    } finally { source.release() }
  }

  return (
    <div
      className="w-full animate-in fade-in duration-150 motion-reduce:animate-none"
      data-testid={tid.accountDeletionFlow}
    >
      {step === "notice" ? (
        <section className="space-y-8">
          <div className="space-y-3">
            <span className="flex size-10 items-center justify-center rounded-full bg-destructive/10 text-destructive">
              <Trash2 className="size-5" />
            </span>
            <h2 ref={titleRef} tabIndex={-1} className="text-xl font-medium tracking-tight outline-none">
              {community_settings_account_delete_title()}
            </h2>
            <p className="text-sm leading-6 text-muted-foreground">
              {community_settings_account_delete_desc()}
            </p>
            <p className="text-sm font-medium">{community_settings_account_delete_irreversible()}</p>
          </div>
          <div className="rounded-xl bg-muted/60 p-4">
            <div className="text-xs text-muted-foreground">
              {community_settings_account_delete_code_dest()}
            </div>
            <div className="mt-1 break-all text-sm font-medium">{email}</div>
          </div>
          {error ? (
            <Alert ref={errorRef} tabIndex={-1} variant="error" className="outline-none">
              {error}
            </Alert>
          ) : null}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="ghost" size="lg" onClick={onCancel} disabled={sending}>
              {common_action_cancel()}
            </Button>
            <Button
              size="lg"
              onClick={sendCode}
              disabled={sending || resendAfter > 0}
              data-testid={tid.accountDeletionSendCode}
            >
              {sending
                ? community_settings_account_delete_sending_code()
                : resendAfter > 0
                  ? community_settings_account_delete_send_in({ seconds: resendAfter })
                  : legal_privacy_delete_step_2_send_code()}
            </Button>
          </div>
        </section>
      ) : (
        <section className="space-y-8">
          <div className="space-y-3">
            <span className="flex size-10 items-center justify-center rounded-full bg-destructive/10 text-destructive">
              <MailWarning className="size-5" />
            </span>
            <h2 ref={titleRef} tabIndex={-1} className="text-xl font-medium tracking-tight outline-none">
              {community_settings_account_delete_code_title()}
            </h2>
            <p className="text-sm leading-6 text-muted-foreground">
              {(() => {
                const [before, after = ""] = community_settings_account_delete_code_sent({
                  email: "\u0000",
                }).split("\u0000")
                return (
                  <>
                    {before}
                    <span className="font-medium text-foreground">{email}</span>
                    {after}
                  </>
                )
              })()}
            </p>
          </div>
          <InputOTP
            ref={otpRef}
            value={otp}
            onChange={(value) => { setOtp(value); setError("") }}
            maxLength={6}
            autoFocus
            disabled={deleting}
            aria-label={community_settings_account_delete_code_aria()}
            aria-invalid={!!error}
            containerClassName="justify-center sm:justify-start"
            data-testid={tid.accountDeletionOtp}
          >
            <InputOTPGroup>
              {Array.from({ length: 6 }, (_, index) => (
                <InputOTPSlot key={index} index={index} className="size-11 text-base" />
              ))}
            </InputOTPGroup>
          </InputOTP>
          {error ? (
            <Alert ref={errorRef} tabIndex={-1} variant="error" className="outline-none">
              {error}
            </Alert>
          ) : null}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-1 sm:flex-row">
              <Button
                variant="ghost"
                size="lg"
                onClick={() => { setError(""); setStep("notice") }}
                disabled={deleting}
              >
                {common_action_back()}
              </Button>
              <Button
                variant="ghost"
                size="lg"
                onClick={sendCode}
                disabled={deleting || sending || resendAfter > 0}
              >
                {sending
                  ? auth_state_sending()
                  : resendAfter > 0
                    ? community_settings_account_delete_resend_in({ seconds: resendAfter })
                    : auth_action_resend_code()}
              </Button>
            </div>
            <Button
              variant="destructive"
              size="lg"
              onClick={deleteAccount}
              disabled={deleting || otp.length !== 6}
              data-testid={tid.accountDeletionSubmit}
            >
              {deleting
                ? community_settings_account_delete_deleting()
                : legal_privacy_delete_step_delete_account()}
            </Button>
          </div>
        </section>
      )}
    </div>
  )
}
