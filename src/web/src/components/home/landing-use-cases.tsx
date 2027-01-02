"use client"

import { useMemo, useState, type ComponentType } from "react"
import * as m from "#paraglide/messages"
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  Code2,
  CornerDownLeft,
  Globe,
  Headphones,
  MessageCircle,
  Palette,
  Rocket,
  Smartphone,
  Users,
  Workflow,
} from "lucide-react"
import { HandAccent } from "@/components/brand/hand-accent"
import { Button, buttonVariants } from "@/components/ui/button"
import { useNearViewport } from "@/hooks/use-near-viewport"
import { useUseCaseListMotion } from "@/hooks/use-use-case-list-motion"
import { trackLandingCtaClicked } from "@/lib/analytics"
import {
  MAX_HOMEPAGE_USE_CASES,
  USE_CASE_BUBBLES,
  selectMatchingUseCases,
  useCases,
  type UseCaseBubbleId,
} from "@/lib/usecases"
import { cn } from "@/lib/utils"
import { DocumentNavigationLink } from "./document-navigation-link"
import styles from "./landing-use-cases.module.css"

const BUBBLE_ICONS: Record<
  UseCaseBubbleId,
  ComponentType<{ size?: number; strokeWidth?: number; "aria-hidden"?: boolean }>
> = {
  coding: Code2,
  design: Palette,
  teamwork: Users,
  automation: Workflow,
  "remote-control": Smartphone,
  "build-a-startup": Rocket,
  "client-support": Headphones,
  "chat-with-friends": MessageCircle,
  "run-a-community": Globe,
}

const BUBBLE_LABELS = new Map<UseCaseBubbleId, string>(
  USE_CASE_BUBBLES.map((bubble) => [bubble.id, bubble.label]),
)

const THUMB_TONES = ["cream", "sky", "sage"] as const

function thumbToneForSlug(slug: string): (typeof THUMB_TONES)[number] {
  let hash = 0
  for (let i = 0; i < slug.length; i += 1) {
    hash = (hash * 31 + slug.charCodeAt(i)) >>> 0
  }
  return THUMB_TONES[hash % THUMB_TONES.length]
}

export function LandingUseCases({ isLoggedIn }: { isLoggedIn: boolean }) {
  const [sectionRef, isNearViewport] = useNearViewport<HTMLElement>("400px 0px")
  const [selectedBubbles, setSelectedBubbles] = useState<readonly UseCaseBubbleId[]>([])
  const isExpanded = selectedBubbles.length > 0

  const selection = useMemo(
    () =>
      isExpanded
        ? selectMatchingUseCases(selectedBubbles, MAX_HOMEPAGE_USE_CASES)
        : { items: [], totalMatches: 0, isFiltered: false },
    [isExpanded, selectedBubbles],
  )
  const selectedSet = useMemo(() => new Set(selectedBubbles), [selectedBubbles])
  const visibleSlugs = useMemo(
    () => selection.items.map((item) => item.slug),
    [selection.items],
  )
  const visibleSlugSet = useMemo(() => new Set(visibleSlugs), [visibleSlugs])

  const { registerCard, registerBubble, registerTray, captureBeforeChange } =
    useUseCaseListMotion(visibleSlugs, isExpanded)

  function toggleBubble(bubbleId: UseCaseBubbleId) {
    captureBeforeChange(bubbleId)
    setSelectedBubbles((prev) =>
      prev.includes(bubbleId)
        ? prev.filter((id) => id !== bubbleId)
        : [...prev, bubbleId],
    )
  }

  function clearBubbles() {
    if (selectedBubbles.length === 0) return
    captureBeforeChange(null)
    setSelectedBubbles([])
  }

  return (
    <section
      ref={sectionRef}
      id="use-cases"
      tabIndex={-1}
      aria-labelledby="use-cases-heading"
      className={styles.section}
      data-expanded={isExpanded ? "true" : "false"}
    >
      <div className={styles.container}>
        <div className={styles.intro}>
          <div className={styles.introText}>
            <h2 id="use-cases-heading">
              {m.home_use_cases_heading_prefix()}
              <HandAccent>{m.home_use_cases_heading_accent()}</HandAccent>
              {m.common_sentence_question()}
            </h2>
            <p>{m.home_use_cases_subline()}</p>
          </div>
          <DocumentNavigationLink href="/usecases" className={styles.allLink}>
            <span>{m.home_use_cases_all_link({ count: useCases.length })}</span>{" "}
            <ArrowRight size={16} aria-hidden="true" />
          </DocumentNavigationLink>
        </div>

        <div className={styles.stage} data-expanded={isExpanded ? "true" : "false"}>
          <div className={styles.picker}>
            <div className={styles.pickerMeta}>
              <span className={styles.pickerPrompt}>
                {isExpanded
                  ? selectedBubbles.length === 1
                    ? m.home_use_cases_latched_one({ count: selectedBubbles.length })
                    : m.home_use_cases_latched_other({ count: selectedBubbles.length })
                  : m.home_use_cases_prompt()}
              </span>
            </div>

            <div ref={registerTray} className={styles.keyboardChassis}>
              <div className={styles.keyboardBezel}>
                <div className={styles.bezelLeft}>
                  <span className={styles.modelPlate} translate="no">ALOOK · KEY-09</span>
                  {isExpanded && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      className={styles.escKey}
                      onClick={clearBubbles}
                      aria-label={m.home_use_cases_reset_aria()}
                    >
                      <span translate="no">ESC</span>
                    </Button>
                  )}
                </div>
                <div className={styles.statusLeds} aria-hidden="true">
                  <span className={styles.statusLed} data-lit={selectedBubbles.length >= 1 ? "true" : undefined} />
                  <span className={styles.statusLed} data-lit={selectedBubbles.length >= 2 ? "true" : undefined} />
                  <span className={styles.statusLed} data-lit={selectedBubbles.length >= 3 ? "true" : undefined} />
                </div>
              </div>

              <div className={styles.keyBed}>
                <div
                  role="group"
                  aria-label={m.home_use_cases_keys_aria()}
                  className={styles.keys}
                >
                  {USE_CASE_BUBBLES.map((bubble) => {
                    const isSelected = selectedSet.has(bubble.id)
                    const Icon = isSelected ? Check : BUBBLE_ICONS[bubble.id]
                    return (
                      <Button
                        key={bubble.id}
                        ref={(node) => registerBubble(bubble.id, node)}
                        type="button"
                        variant={isSelected ? "default" : "secondary"}
                        aria-pressed={isSelected}
                        data-bubble-id={bubble.id}
                        data-selected={isSelected ? "true" : undefined}
                        className={styles.keycap}
                        onClick={() => toggleBubble(bubble.id)}
                      >
                        <span className={styles.keycapTop}>
                          <span className={styles.keycapIcon} aria-hidden="true">
                            <Icon size={14} strokeWidth={isSelected ? 2.6 : 1.95} aria-hidden={true} />
                          </span>
                          <span className={styles.keycapLed} aria-hidden="true" />
                        </span>
                        <span className={styles.keycapLabel}>{bubble.label}</span>
                      </Button>
                    )
                  })}
                  <DocumentNavigationLink
                    href={isLoggedIn ? "/c/me" : "/sign-in"}
                    ref={(node) => registerBubble("__return", node)}
                    data-variant="default"
                    className={cn(buttonVariants({ variant: "default" }), styles.keycap, styles.returnKey)}
                    data-testid="landing-use-cases-return-cta"
                    onClick={(event) =>
                      trackLandingCtaClicked(
                        { cta_name: isLoggedIn ? "use_cases_open_app" : "use_cases_get_started" },
                        event,
                      )
                    }
                  >
                    <span className={styles.returnKeyTop}>
                      <span className={styles.returnKeyTag} translate="no">RETURN</span>
                      <CornerDownLeft size={15} strokeWidth={2.4} aria-hidden="true" />
                    </span>
                    <span className={styles.keycapLabel}>
                      {isLoggedIn ? m.common_open_alook() : m.common_action_try_alook()}
                    </span>
                  </DocumentNavigationLink>
                </div>
              </div>
            </div>
          </div>

          {isExpanded && (
            <div className={styles.results} aria-live="polite">
              <div className={styles.resultsMeta}>
                <div className={styles.resultsHeading}>
                  <span className={styles.resultsTitle}>{m.home_use_cases_results_title()}</span>
                  <span className={styles.resultsCount}>
                    {selection.totalMatches > selection.items.length
                      ? m.home_use_cases_results_top_of({
                        shown: selection.items.length,
                        total: selection.totalMatches,
                      })
                      : selection.items.length === 1
                        ? m.home_use_cases_results_count_one({ count: selection.items.length })
                        : m.home_use_cases_results_count_other({ count: selection.items.length })}
                  </span>
                </div>
                {selection.totalMatches > selection.items.length && (
                  <DocumentNavigationLink href="/usecases" className={styles.moreLink}>
                    <span>{m.home_use_cases_browse_all()}</span> <ArrowRight size={14} aria-hidden="true" />
                  </DocumentNavigationLink>
                )}
              </div>

              <ul className={styles.deck} data-testid="landing-use-case-list">
                {selection.items.map((useCase, index) => {
                  const isSpotlight = index === 0
                  const matchedLabels = useCase.bubbles
                    .filter((bubbleId) => selectedSet.has(bubbleId))
                    .map((bubbleId) => BUBBLE_LABELS.get(bubbleId))
                    .filter((label): label is string => Boolean(label))
                  const tone = thumbToneForSlug(useCase.slug)
                  return (
                    <li
                      key={useCase.slug}
                      ref={(node) => registerCard(useCase.slug, node)}
                      className={cn(styles.cardItem, isSpotlight && styles.cardItemSpotlight)}
                    >
                      <DocumentNavigationLink
                        href={`/usecases/${useCase.slug}`}
                        className={cn(
                          styles.card,
                          isSpotlight ? styles.cardSpotlight : styles.cardCompact,
                        )}
                        data-testid={`landing-use-case-card-${useCase.slug}`}
                        data-spotlight={isSpotlight ? "true" : undefined}
                      >
                        <span
                          className={styles.thumb}
                          data-tone={tone}
                          data-tilt={index % 2 === 0 ? "left" : "right"}
                          aria-hidden="true"
                        >
                          <img
                            src={useCase.image}
                            alt=""
                            width={320}
                            height={200}
                            loading={isNearViewport ? "eager" : "lazy"}
                            decoding="async"
                            draggable={false}
                            className={styles.thumbImage}
                          />
                        </span>
                        <span className={styles.cardBody}>
                          <span className={styles.cardTopRow}>
                            {matchedLabels.length > 0 && (
                              <span className={styles.cardStamp} data-matched="true">
                                {matchedLabels.join(" · ")}
                              </span>
                            )}
                            <ArrowUpRight
                              size={15}
                              className={styles.cardArrow}
                              aria-hidden="true"
                            />
                          </span>
                          <span className={styles.cardTitle}>{useCase.cardTitle}</span>
                          <span className={styles.cardSummary}>{useCase.cardSummary}</span>
                        </span>
                      </DocumentNavigationLink>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </div>

        <div hidden>
          {useCases
            .filter(({ slug }) => !visibleSlugSet.has(slug))
            .map(({ slug, title }) => (
              <DocumentNavigationLink key={slug} href={`/usecases/${slug}`}>
                {title}
              </DocumentNavigationLink>
            ))}
        </div>
      </div>
    </section>
  )
}
