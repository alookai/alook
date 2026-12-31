"use client"

import * as m from "#paraglide/messages"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { community_bots_model_custom_aria } from "#paraglide/messages/community_bots_model_custom_aria"
import { community_bots_model_custom_option } from "#paraglide/messages/community_bots_model_custom_option"
import { community_bots_model_filter_aria } from "#paraglide/messages/community_bots_model_filter_aria"
import { community_bots_model_id_placeholder } from "#paraglide/messages/community_bots_model_id_placeholder"
import { community_bots_model_loading } from "#paraglide/messages/community_bots_model_loading"
import { community_bots_model_no_matches } from "#paraglide/messages/community_bots_model_no_matches"
import {
  community_bots_model_provider_placeholder,
} from "#paraglide/messages/community_bots_model_provider_placeholder"
import { community_bots_model_required_label } from "#paraglide/messages/community_bots_model_required_label"
import { tools_codex_model_label } from "#paraglide/messages/tools_codex_model_label"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useEffect, useId, useMemo } from "react"
import { isImeConfirming } from "@/lib/ime"
import { Skeleton } from "@/components/ui/skeleton"
import {
  allowsCustomModelInput,
  modelSelectState,
  modelNameFromSelect,
  MODEL_SELECT_DEFAULT,
  MODEL_SELECT_CUSTOM,
  requiresExplicitModel,
  requiresProviderModelFormat,
  validateRuntimeModelFormat,
} from "@alook/shared"
import type { CommunityMachineRuntime } from "@alook/shared"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectSeparator,
} from "@/components/ui/select"
import { BotSelectMenuContent, BotSelectMenuItem } from "./bot-select-menu"
import { cn } from "@/lib/utils"
import { tid } from "@/lib/community/testids"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"

/**
 * The picker keeps its OWN Select/custom-text state rather than deriving purely
 * from `value`, because "Custom… selected with an empty name" and "Default" both
 * map to a `null` stored value — only local state can tell them apart, so the
 * text input stays revealed after choosing Custom…. The state re-seeds from
 * props whenever `value`/`runtime` change externally (runtime switch, a
 * different bot opening), detected by comparing the incoming value against what
 * local state currently resolves to — so it never clobbers on its own echo.
 */
export function ModelField({
  runtime,
  value,
  onChange,
  disabled,
  error,
  discovery,
  menu,
}: {
  runtime: Pick<CommunityMachineRuntime, "id" | "reasoning"> | null
  value: string | null
  onChange: (v: string | null) => void
  disabled?: boolean
  error?: string
  menu?: { open: boolean; container: HTMLElement | null }
  discovery?: {
    isPending: boolean
    error: string | null
    onOpenChange: (open: boolean) => void
    retry: () => void
  }
}) {
  const hintId = useId()
  const required = requiresExplicitModel(runtime?.id)
  const models = useMemo(
    () => runtime?.reasoning?.models
      .filter((model) => model.id !== MODEL_SELECT_DEFAULT && model.id !== MODEL_SELECT_CUSTOM) ?? [],
    [runtime],
  )
  const modelIds = useMemo(() => models.map((model) => model.id), [models])
  const seed = useMemo(() => modelSelectState(modelIds, value), [modelIds, value])

  const [selectValue, setSelectValue] = useAtom(useCreateAtom(seed.selectValue))
  const [customName, setCustomName] = useAtom(useCreateAtom(seed.customName))
  const [filterQuery, setFilterQuery] = useAtom(useCreateAtom(""))
  const localChange = useCreateAtom<{ runtime: typeof runtime; value: string | null } | null>(null)

  // Re-seed whenever the selected machine/runtime snapshot or stored value
  // changes. This is required even when the stored string is unchanged: a
  // value can be a reported option on machine A and Custom… on machine B.
  useEffect(() => {
    const change = localChange.get()
    localChange.set(null)
    if (change && change.runtime === runtime && change.value === value) return
    setSelectValue(seed.selectValue)
    setCustomName(seed.customName)
    setFilterQuery("")
  }, [seed, runtime, value, localChange, setCustomName, setFilterQuery, setSelectValue])

  const isCustomSelected = selectValue === MODEL_SELECT_CUSTOM
  const requiresProviderModel = requiresProviderModelFormat(runtime?.id)
  const allowCustom = allowsCustomModelInput(runtime?.id, modelIds)
  const showCustomInput = allowCustom && isCustomSelected
  const isLegacyOutOfCatalog = !allowCustom && isCustomSelected && customName.trim().length > 0
  const liveFormatError = showCustomInput
    ? validateRuntimeModelFormat(runtime?.id, customName, modelIds)
    : undefined
  const effectiveError = error ?? liveFormatError
  const helperCopy = isLegacyOutOfCatalog
    ? m.community_bots_model_hint_legacy()
    : requiresProviderModel
      ? showCustomInput
        ? m.community_bots_model_hint_provider_custom()
        : allowCustom
          ? m.community_bots_model_hint_provider_choose()
          : m.community_bots_model_hint_choose()
      : m.community_bots_model_hint_choose()
  const showHint = Boolean(
    effectiveError
    || isLegacyOutOfCatalog
    || required
    || (requiresProviderModel && showCustomInput),
  )
  const defaultLabel = runtime
    ? m.community_bots_model_default_runtime({ runtime: runtimeLabel(runtime.id) })
    : m.community_settings_server_theme_default()
  const placeholder = required ? m.community_bots_model_select_placeholder() : defaultLabel
  const normalizedFilter = filterQuery.trim().toLowerCase()
  const filteredModels = normalizedFilter
    ? models.filter((model) => model.id.toLowerCase().includes(normalizedFilter)
      || model.displayName?.toLowerCase().includes(normalizedFilter))
    : models

  // Base UI resolves the collapsed-trigger label from `items` (value → label).
  // Without it, SelectValue renders the raw value — fine for catalog ids
  // (value === label) but leaks the `__default__` / `__custom__` sentinels.
  // Same pattern as runtime-select.tsx.
  const items = [
    ...(!required ? [{ value: MODEL_SELECT_DEFAULT, label: defaultLabel }] : []),
    ...(allowCustom
      ? [{ value: MODEL_SELECT_CUSTOM, label: community_bots_model_custom_option() }]
      : isLegacyOutOfCatalog
        ? [{ value: MODEL_SELECT_CUSTOM, label: customName }]
        : []),
    ...models.map((model) => ({
      value: model.id,
      label: model.displayName && model.displayName !== model.id
        ? `${model.id} — ${model.displayName}`
        : model.id,
    })),
  ]

  return (
    <div className="flex flex-col gap-2">
      <Label className="text-xs text-muted-foreground">
        {required ? community_bots_model_required_label() : tools_codex_model_label()}
      </Label>
      <Select
        open={menu ? menu.open && Boolean(menu.container) : undefined}
        modal={menu ? false : undefined}
        items={items}
        value={required && selectValue === MODEL_SELECT_DEFAULT ? null : selectValue}
        onValueChange={(next: string | null, details) => {
          if (details.reason === "none" && normalizedFilter && modelIds.includes(selectValue)) {
            details.cancel()
            return
          }
          // Base UI can emit `null` on clear — treat it as Default.
          const nextValue = next ?? MODEL_SELECT_DEFAULT
          setSelectValue(nextValue)
          // Custom… keeps the text field revealed even when empty (emits null
          // until something is typed); any other value maps through the helper.
          const nextModel = modelNameFromSelect(nextValue, customName)
          localChange.set({ runtime, value: nextModel })
          onChange(nextModel)
        }}
        onOpenChange={(open) => {
          discovery?.onOpenChange(open)
          if (!open) setFilterQuery("")
        }}
        disabled={disabled}
      >
        <SelectTrigger
          data-testid={tid.botModelSelect}
          aria-label={tools_codex_model_label()}
          aria-required={required}
          aria-describedby={showHint ? hintId : undefined}
          aria-invalid={Boolean(effectiveError)}
          aria-busy={discovery?.isPending || undefined}
          className="w-full data-[size=default]:h-11 sm:data-[size=default]:h-8"
        >
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <BotSelectMenuContent
          portalContainer={menu?.container}
          finalFocus={menu ? false : undefined}
          alignItemWithTrigger={false}
          className={cn("flex flex-col overflow-y-hidden **:[[role=listbox]]:flex **:[[role=listbox]]:min-h-0 **:[[role=listbox]]:flex-col", menu && "max-h-none")}
        >
          {discovery?.isPending && (
            <div
              role="status"
              aria-label={community_bots_model_loading()}
              aria-busy="true"
              className="shrink-0 space-y-1 px-2 py-1.5"
            >
              <span className="sr-only">{community_bots_model_loading()}</span>
              {["w-32", "w-24", "w-28"].map((width, index) => (
                <div key={index} aria-hidden="true" className="flex h-8 items-center rounded-md px-1.5">
                  <Skeleton className={`h-3.5 ${width} rounded`} />
                </div>
              ))}
            </div>
          )}
          {discovery?.error && (
            <div className="flex shrink-0 items-center gap-2 px-2 py-2">
              <p role="alert" className="min-w-0 flex-1 text-xs text-destructive">{discovery.error}</p>
              <Button type="button" variant="ghost" size="sm" className="h-11 shrink-0 sm:h-8"
                onClick={(event) => { event.stopPropagation(); discovery.retry() }}>
                {common_action_retry()}
              </Button>
            </div>
          )}
          {modelIds.length === 0 ? (
            <>
              {!required && <BotSelectMenuItem value={MODEL_SELECT_DEFAULT}>{defaultLabel}</BotSelectMenuItem>}
              <BotSelectMenuItem value={MODEL_SELECT_CUSTOM}>
                {community_bots_model_custom_option()}
              </BotSelectMenuItem>
            </>
          ) : (
            <>
              <div data-testid="bot-model-fixed-controls" className="shrink-0">
                <div className="p-1.5">
                  <Input
                    autoFocus={!menu}
                    data-testid="bot-model-filter-input"
                    value={filterQuery}
                    placeholder={community_bots_model_filter_aria()}
                    aria-label={community_bots_model_filter_aria()}
                    onChange={(event) => setFilterQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (isImeConfirming(event)) return
                      if (event.key === "Enter") {
                        const highlighted = event.currentTarget
                          .closest('[role="listbox"]')
                          ?.querySelector<HTMLElement>("[data-highlighted]")
                        if (highlighted) {
                          event.preventDefault()
                          event.stopPropagation()
                          highlighted.click()
                        }
                        return
                      }
                      if (!["ArrowDown", "ArrowUp", "Escape", "Tab"].includes(event.key)) {
                        event.stopPropagation()
                      }
                    }}
                    className="h-10 font-mono sm:h-8"
                  />
                </div>
                {!required && <BotSelectMenuItem value={MODEL_SELECT_DEFAULT}>{defaultLabel}</BotSelectMenuItem>}
                {allowCustom && (
                  <BotSelectMenuItem value={MODEL_SELECT_CUSTOM}>
                    {community_bots_model_custom_option()}
                  </BotSelectMenuItem>
                )}
                {(!required || allowCustom) && <SelectSeparator className="mx-1 my-1.5" />}
              </div>
              <ScrollArea
                className="flex min-h-0 flex-col"
                viewportProps={{ "data-testid": "bot-model-probe-results" }}
                viewportClassName="min-h-0 max-h-[min(18rem,50dvh)] overflow-x-hidden overflow-y-auto"
              >
                {filteredModels.map((model) => (
                  <BotSelectMenuItem key={model.id} value={model.id}>
                    {model.displayName && model.displayName !== model.id ? (
                      <div className="flex min-w-0 flex-col items-start gap-0.5">
                        <span>{model.displayName}</span>
                        <span className="max-w-full break-all whitespace-normal font-mono text-xs text-muted-foreground">
                          {model.id}
                        </span>
                      </div>
                    ) : (
                      <span className="font-mono">{model.id}</span>
                    )}
                  </BotSelectMenuItem>
                ))}
                {normalizedFilter && filteredModels.length === 0 ? (
                  <p role="status" className="px-2 py-2 text-xs text-muted-foreground">
                    {community_bots_model_no_matches()}
                  </p>
                ) : null}
              </ScrollArea>
            </>
          )}
        </BotSelectMenuContent>
      </Select>
      {showCustomInput && (
        <Input
          data-testid="bot-model-custom-input"
          aria-label={community_bots_model_custom_aria()}
          aria-required={required}
          aria-describedby={showHint ? hintId : undefined}
          aria-invalid={Boolean(effectiveError)}
          value={customName}
          disabled={disabled}
          placeholder={
            requiresProviderModel
              ? community_bots_model_provider_placeholder()
              : community_bots_model_id_placeholder()
          }
          onChange={(e) => {
            setCustomName(e.target.value)
            const nextModel = modelNameFromSelect(MODEL_SELECT_CUSTOM, e.target.value)
            localChange.set({ runtime, value: nextModel })
            onChange(nextModel)
          }}
          className="h-11 font-mono sm:h-8"
        />
      )}
      {showHint ? (
        <p
          id={hintId}
          role={effectiveError ? "alert" : isLegacyOutOfCatalog ? "status" : undefined}
          className={effectiveError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
        >
          {effectiveError ?? helperCopy}
        </p>
      ) : null}
    </div>
  )
}
