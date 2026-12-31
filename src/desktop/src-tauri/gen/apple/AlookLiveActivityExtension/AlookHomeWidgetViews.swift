import SwiftUI
import WidgetKit

struct AlookHomeWidgetEntry: TimelineEntry {
  let date: Date
  let snapshot: AlookHomeWidgetSnapshot?
}

struct AlookHomeWidgetProvider: TimelineProvider {
  func placeholder(in context: Context) -> AlookHomeWidgetEntry {
    AlookHomeWidgetEntry(date: Date(), snapshot: Self.previewSnapshot())
  }

  func getSnapshot(
    in context: Context,
    completion: @escaping (AlookHomeWidgetEntry) -> Void
  ) {
    let stored = AlookHomeWidgetStore.shared.read()
    let snapshot = stored ?? (context.isPreview ? Self.previewSnapshot() : nil)
    completion(AlookHomeWidgetEntry(date: Date(), snapshot: snapshot))
  }

  func getTimeline(
    in context: Context,
    completion: @escaping (Timeline<AlookHomeWidgetEntry>) -> Void
  ) {
    let now = Date()
    let entry = AlookHomeWidgetEntry(date: now, snapshot: AlookHomeWidgetStore.shared.read())
    let refreshDate = Calendar.current.date(byAdding: .minute, value: 15, to: now)
      ?? now.addingTimeInterval(900)
    completion(Timeline(entries: [entry], policy: .after(refreshDate)))
  }

  private static func previewSnapshot() -> AlookHomeWidgetSnapshot {
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    let state = AlookLiveStatusContentState(
      version: 1,
      revision: 1,
      updatedAtMs: nowMs,
      liveCount: 2,
      tasksCount: 3,
      needsYouCount: 0,
      tasksGlyphState: "running",
      phase: "active",
      liveBots: [
        AlookLiveStatusBot(id: "preview_a", name: "Alli", avatarUrl: nil),
        AlookLiveStatusBot(id: "preview_b", name: "Cecilia", avatarUrl: nil),
      ],
      items: [
        AlookLiveStatusRow(
          kind: "task",
          title: "Alli",
          subtitle: "Working",
          deepLink: alookOpenTasksPanelDeepLink,
          accent: "green",
          updatedAtMs: nowMs - 120_000
        ),
      ]
    )
    return AlookHomeWidgetSnapshot(
      authState: .signedIn,
      viewerUserId: "preview",
      state: state,
      savedAtMs: nowMs
    )
  }
}

private struct AlookLedHousingView: View {
  let count: Int
  let isAttention: Bool
  let isIdle: Bool
  let dotSize: CGFloat
  let onDarkSurface: Bool

  var body: some View {
    let bg: Color = {
      if isIdle {
        return onDarkSurface ? Color.white.opacity(0.05) : Color.black.opacity(0.05)
      }
      if isAttention {
        return LivePalette.amber.opacity(onDarkSurface ? 0.12 : 0.10)
      }
      return LivePalette.emerald.opacity(onDarkSurface ? 0.11 : 0.08)
    }()
    let border: Color = {
      if isIdle {
        return onDarkSurface ? Color.white.opacity(0.09) : Color.black.opacity(0.09)
      }
      if isAttention {
        return LivePalette.amber.opacity(onDarkSurface ? 0.30 : 0.26)
      }
      return LivePalette.emerald.opacity(onDarkSurface ? 0.26 : 0.22)
    }()
    DotMatrixLedView(
      count: count,
      isAttention: isAttention,
      dotSize: dotSize,
      onDarkSurface: onDarkSurface,
      isIdle: isIdle
    )
    .padding(.horizontal, 9)
    .padding(.vertical, 6)
    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(bg))
    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(border, lineWidth: 1))
  }
}

private struct AlookSmallWidgetView: View {
  let mode: AlookHomeWidgetDisplayMode
  let isDark: Bool

  var body: some View {
    switch mode {
    case .active(let state):
      let isAttention = state.needsYouCount > 0
      let layout = alookLiveStatusAvatarSlots(liveCount: state.liveCount, liveBots: state.liveBots)
      let firstRow = state.items.first
      let formattedRow = firstRow.map {
        alookLiveStatusFormatRowLine(title: $0.title, subtitle: $0.subtitle)
      }
      let stripTitle = (formattedRow?.isEmpty == false ? formattedRow : nil)
        ?? (state.liveCount > 0 ? "\(state.liveCount) live" : "Open Tasks")
      let stripAmber = isAttention || firstRow?.kind == "needs_you" || firstRow?.accent == "amber"
      let stripBg = stripAmber
        ? LivePalette.amber.opacity(isDark ? 0.12 : 0.10)
        : LivePalette.emerald.opacity(isDark ? 0.10 : 0.08)
      let dotColor = stripAmber
        ? (isDark ? LivePalette.amber : LivePalette.amberLightLed)
        : (isDark ? LivePalette.emerald : LivePalette.emeraldLightLed)

      VStack(alignment: .leading, spacing: 0) {
        HStack {
          AlookMascotView(size: 20)
          Spacer(minLength: 4)
          TasksCountPillView(state: state, onDarkSurface: isDark, compact: true)
            .privacySensitive()
        }
        Spacer(minLength: 6)
        HStack(spacing: 10) {
          AlookLedHousingView(
            count: state.liveCount,
            isAttention: isAttention,
            isIdle: false,
            dotSize: 3.1,
            onDarkSurface: isDark
          )
          .privacySensitive()
          VStack(alignment: .leading, spacing: 5) {
            Text(state.liveCount > 0 ? "Live" : "0 live")
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(isDark ? Color.white : Color.primary)
            if layout.showLiveCluster {
              LiveAvatarChipsView(layout: layout, onDarkSurface: isDark, size: 19)
            }
          }
          .privacySensitive()
          Spacer(minLength: 0)
        }
        Spacer(minLength: 6)
        HStack(spacing: 6) {
          Circle().fill(dotColor).frame(width: 6, height: 6)
          Text(stripTitle)
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(isDark ? Color.white : Color.primary)
            .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 8)
        .padding(.vertical, 5.5)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(stripBg))
        .privacySensitive()
      }

    case .empty:
      VStack(alignment: .leading, spacing: 0) {
        HStack {
          AlookMascotView(size: 20)
          Spacer(minLength: 4)
          Text("0 tasks")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(isDark ? Color.white.opacity(0.76) : Color.secondary)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(Capsule().fill(isDark ? Color.white.opacity(0.10) : Color.black.opacity(0.06)))
        }
        Spacer(minLength: 6)
        HStack(spacing: 10) {
          AlookLedHousingView(
            count: 0,
            isAttention: false,
            isIdle: true,
            dotSize: 3.1,
            onDarkSurface: isDark
          )
          VStack(alignment: .leading, spacing: 2) {
            Text("0 live")
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(isDark ? Color.white : Color.primary)
            Text("Idle")
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(isDark ? Color.white.opacity(0.62) : Color.secondary)
          }
          Spacer(minLength: 0)
        }
        Spacer(minLength: 6)
        Text("All caught up")
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(isDark ? Color.white : Color.primary)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, 8)
          .padding(.vertical, 5.5)
          .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
              .fill(isDark ? Color.white.opacity(0.05) : Color.black.opacity(0.045))
          )
      }

    case .signedOut:
      VStack(alignment: .leading, spacing: 0) {
        HStack {
          AlookMascotView(size: 22)
          Spacer(minLength: 4)
          Image(systemName: "chevron.right")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(isDark ? Color.white.opacity(0.42) : Color.secondary)
        }
        Spacer(minLength: 8)
        VStack(alignment: .leading, spacing: 3) {
          Text("Sign in to Alook")
            .font(.system(size: 13, weight: .bold))
            .foregroundStyle(isDark ? Color.white : Color.primary)
          Text("Live sessions and tasks appear here.")
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(isDark ? Color.white.opacity(0.62) : Color.secondary)
            .lineLimit(2)
        }
      }
    }
  }
}

private struct AlookMediumWidgetView: View {
  let mode: AlookHomeWidgetDisplayMode
  let isDark: Bool

  var body: some View {
    switch mode {
    case .active(let state):
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 8) {
          LiveAvatarStackView(state: state, onDarkSurface: isDark)
          Spacer(minLength: 4)
          TasksCountPillView(state: state, onDarkSurface: isDark)
            .privacySensitive()
        }
        if !state.items.isEmpty {
          LiveStatusRowsView(state: state, onDarkSurface: isDark)
            .privacySensitive()
        }
        Spacer(minLength: 0)
      }

    case .empty:
      VStack(alignment: .leading, spacing: 10) {
        HStack {
          HStack(spacing: 6) {
            AlookMascotView(size: 19)
            Text("Alook")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(isDark ? Color.white : Color.primary)
          }
          Spacer(minLength: 4)
          Text("0 tasks")
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(isDark ? Color.white.opacity(0.76) : Color.secondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(Capsule().fill(isDark ? Color.white.opacity(0.10) : Color.black.opacity(0.06)))
        }
        HStack(spacing: 12) {
          AlookLedHousingView(
            count: 0,
            isAttention: false,
            isIdle: true,
            dotSize: 2.9,
            onDarkSurface: isDark
          )
          VStack(alignment: .leading, spacing: 2) {
            Text("All caught up")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(isDark ? Color.white : Color.primary)
            Text("0 live · 0 tasks")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(isDark ? Color.white.opacity(0.62) : Color.secondary)
          }
          Spacer(minLength: 4)
          Image(systemName: "chevron.right")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(isDark ? Color.white.opacity(0.38) : Color.secondary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .fill(isDark ? Color.white.opacity(0.045) : Color.black.opacity(0.038))
        )
        Spacer(minLength: 0)
      }

    case .signedOut:
      VStack(alignment: .leading, spacing: 10) {
        HStack {
          HStack(spacing: 6) {
            AlookMascotView(size: 20)
            Text("Alook")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(isDark ? Color.white : Color.primary)
          }
          Spacer(minLength: 4)
          Image(systemName: "chevron.right")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(isDark ? Color.white.opacity(0.42) : Color.secondary)
        }
        VStack(alignment: .leading, spacing: 3) {
          Text("Sign in to Alook")
            .font(.system(size: 13, weight: .bold))
            .foregroundStyle(isDark ? Color.white : Color.primary)
          Text("Open Alook to view live sessions and tasks.")
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(isDark ? Color.white.opacity(0.62) : Color.secondary)
            .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .padding(.vertical, 11)
        .background(
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .fill(isDark ? Color.white.opacity(0.045) : Color.black.opacity(0.038))
        )
        Spacer(minLength: 0)
      }
    }
  }
}

private struct AlookHomeWidgetRootView: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.colorScheme) private var colorScheme
  let entry: AlookHomeWidgetEntry

  var body: some View {
    let isDark = colorScheme == .dark
    let mode = alookHomeWidgetResolveDisplayMode(entry.snapshot)
    let needsAttention: Bool = {
      if case .active(let state) = mode { return state.needsYouCount > 0 }
      return false
    }()
    let cardBg = isDark ? LivePalette.darkCardBg : LivePalette.lightCardBg
    let accentBorder = needsAttention
      ? LivePalette.amber.opacity(isDark ? 0.48 : 0.40)
      : Color.clear

    Group {
      if family == .systemSmall {
        AlookSmallWidgetView(mode: mode, isDark: isDark)
      } else {
        AlookMediumWidgetView(mode: mode, isDark: isDark)
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .overlay(
      RoundedRectangle(cornerRadius: 22, style: .continuous)
        .stroke(accentBorder, lineWidth: needsAttention ? 1.5 : 0)
        .padding(1)
    )
    .alookWidgetContainerBackground(cardBg)
    .widgetURL(alookHomeWidgetPrimaryDeepLink(mode))
  }
}

private extension View {
  @ViewBuilder
  func alookWidgetContainerBackground(_ color: Color) -> some View {
    if #available(iOS 17.0, *) {
      self.containerBackground(for: .widget) { color }
    } else {
      self.background(color)
    }
  }
}

struct AlookHomeWidget: Widget {
  var body: some WidgetConfiguration {
    let config = StaticConfiguration(kind: alookHomeWidgetKind, provider: AlookHomeWidgetProvider()) { entry in
      AlookHomeWidgetRootView(entry: entry)
    }
    .configurationDisplayName("Alook Live Status")
    .description("Live sessions and tasks at a glance.")
    .supportedFamilies([.systemSmall, .systemMedium])

    if #available(iOS 17.0, *) {
      return config.contentMarginsDisabled()
    } else {
      return config
    }
  }
}
