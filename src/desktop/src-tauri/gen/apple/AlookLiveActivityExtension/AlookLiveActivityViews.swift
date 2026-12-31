import ActivityKit
import SwiftUI
import WidgetKit

enum LivePalette {
  static let mascotOrange = Color(red: 1.0, green: 0.60, blue: 0.082)
  static let emerald = Color(red: 0.133, green: 0.773, blue: 0.369)
  static let emeraldLightLed = Color(red: 0.082, green: 0.502, blue: 0.239)
  static let amber = Color(red: 0.984, green: 0.749, blue: 0.141)
  static let amberLightLed = Color(red: 0.851, green: 0.467, blue: 0.024)
  static let amberTextLight = Color(red: 0.68, green: 0.38, blue: 0.02)
  static let lightCardBg = Color(red: 0.980, green: 0.965, blue: 0.933)
  static let darkCardBg = Color(red: 0.078, green: 0.086, blue: 0.102)
  static let avatarPalette: [Color] = [
    Color(red: 0.27, green: 0.68, blue: 0.66),
    Color(red: 0.54, green: 0.35, blue: 0.62),
    Color(red: 0.42, green: 0.55, blue: 0.69),
    Color(red: 0.90, green: 0.36, blue: 0.46),
  ]

  static func avatarColor(for id: String) -> Color {
    let hash = id.unicodeScalars.reduce(0) { ($0 &* 31) &+ Int($1.value) }
    return avatarPalette[abs(hash) % avatarPalette.count]
  }
}

struct AlookMascotView: View {
  let size: CGFloat

  var body: some View {
    Canvas { context, canvasSize in
      let scale = min(canvasSize.width, canvasSize.height) / 1102.0
      let ox: CGFloat = 54.0
      let oy: CGFloat = 48.0
      func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
        CGPoint(x: (x - ox) * scale, y: (y - oy) * scale)
      }
      func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> CGRect {
        CGRect(x: (x - ox) * scale, y: (y - oy) * scale, width: w * scale, height: h * scale)
      }

      var bodyPath = Path()
      bodyPath.move(to: pt(73.4, 800.0))
      bodyPath.addLine(to: pt(80.3, 602.0))
      bodyPath.addCurve(to: pt(434.6, 198.2), control1: pt(88.7, 361.2), control2: pt(232.4, 217.6))
      bodyPath.addCurve(to: pt(702.4, 98.5), control1: pt(507.5, 190.8), control2: pt(540.7, 92.9))
      bodyPath.addCurve(to: pt(1136.0, 638.9), control1: pt(972.9, 108.0), control2: pt(1146.3, 345.3))
      bodyPath.addLine(to: pt(1129.1, 836.9))
      bodyPath.addCurve(to: pt(591.5, 1098.9), control1: pt(1122.8, 1018.3), control2: pt(954.4, 1111.5))
      bodyPath.addCurve(to: pt(73.4, 800.0), control1: pt(228.5, 1086.2), control2: pt(67.0, 981.4))
      bodyPath.closeSubpath()
      context.fill(bodyPath, with: .color(LivePalette.mascotOrange))

      context.fill(Path(ellipseIn: rect(430.3, 399.6, 139.0, 135.8)), with: .color(.white))
      context.fill(Path(ellipseIn: rect(689.0, 399.6, 139.0, 135.8)), with: .color(.white))
      context.fill(Path(ellipseIn: rect(489.4, 447.5, 66.0, 66.0)), with: .color(.black))
      context.fill(Path(ellipseIn: rect(748.1, 447.5, 66.0, 66.0)), with: .color(.black))

      var smile = Path()
      smile.move(to: pt(532.0, 629.0))
      smile.addQuadCurve(to: pt(726.0, 590.0), control: pt(636.0, 650.0))
      context.stroke(
        smile,
        with: .color(.black),
        style: StrokeStyle(lineWidth: max(1.1, 46.0 * scale), lineCap: .round)
      )
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

struct DotMatrixLedView: View {
  let count: Int
  let isAttention: Bool
  let dotSize: CGFloat
  var onDarkSurface: Bool = true
  var isIdle: Bool = false

  var body: some View {
    let text = alookLiveStatusFormatCompactCount(count)
    let glyphs = text.compactMap { alookLiveStatusDotGlyphs[$0] }
    let step = dotSize + max(0.7, dotSize * 0.42)
    let glyphSpacing = max(1.4, dotSize * 0.9)
    let litColor: Color = {
      if isIdle {
        return onDarkSurface ? Color.white.opacity(0.28) : Color.black.opacity(0.26)
      }
      if isAttention {
        return onDarkSurface ? LivePalette.amber : LivePalette.amberLightLed
      }
      return onDarkSurface ? LivePalette.emerald : LivePalette.emeraldLightLed
    }()
    let unlitColor = onDarkSurface ? Color.white.opacity(0.11) : Color.black.opacity(0.09)
    let totalCols = glyphs.reduce(0) { $0 + ($1.first?.count ?? 0) }
    let totalWidth = CGFloat(totalCols) * step + CGFloat(max(0, glyphs.count - 1)) * glyphSpacing
    let totalHeight = 7.0 * step

    Canvas { context, _ in
      var offsetX: CGFloat = 0
      for glyph in glyphs {
        let cols = glyph.first?.count ?? 0
        for (rowIdx, row) in glyph.enumerated() {
          for (colIdx, ch) in row.enumerated() {
            let rect = CGRect(
              x: offsetX + CGFloat(colIdx) * step,
              y: CGFloat(rowIdx) * step,
              width: dotSize,
              height: dotSize
            )
            context.fill(Path(ellipseIn: rect), with: .color(ch == "1" ? litColor : unlitColor))
          }
        }
        offsetX += CGFloat(cols) * step + glyphSpacing
      }
    }
    .frame(width: max(dotSize * 3, totalWidth), height: totalHeight)
    .accessibilityLabel("\(count) live")
  }
}

struct LiveAvatarChipsView: View {
  let layout: AlookLiveAvatarSlotLayout
  let onDarkSurface: Bool
  var size: CGFloat = 18

  var body: some View {
    let viewerUserId = AlookHomeWidgetStore.shared.read()?.viewerUserId
    HStack(spacing: -5) {
      ForEach(Array(layout.visibleBots.enumerated()), id: \.element.id) { index, bot in
        let initial = String(bot.name.prefix(1)).uppercased()
        let cached = AlookLiveAvatarCache.shared.loadUIImage(viewerUserId: viewerUserId, avatarUrl: bot.avatarUrl)
        ZStack {
          if let cached {
            Image(uiImage: cached).resizable().scaledToFill().clipShape(Circle())
          } else {
            Circle().fill(LivePalette.avatarColor(for: bot.id))
            Text(initial)
              .font(.system(size: max(8, size * 0.48), weight: .bold))
              .foregroundStyle(.white)
          }
        }
        .frame(width: size, height: size)
        .overlay(Circle().stroke(LivePalette.emerald, lineWidth: 1.5))
        .zIndex(Double(index))
      }
      if layout.overflowCount > 0 {
        ZStack {
          Circle().fill(onDarkSurface ? Color.white.opacity(0.16) : Color.black.opacity(0.08))
          Text("+\(layout.overflowCount)")
            .font(.system(size: max(7, size * 0.42), weight: .bold, design: .rounded))
            .foregroundStyle(onDarkSurface ? Color.white : Color.primary)
        }
        .frame(width: size, height: size)
        .overlay(Circle().stroke(LivePalette.emerald, lineWidth: 1.5))
        .zIndex(Double(layout.visibleBots.count + 1))
      }
    }
  }
}

struct LiveAvatarStackView: View {
  let state: AlookLiveStatusContentState
  let onDarkSurface: Bool

  var body: some View {
    let layout = alookLiveStatusAvatarSlots(liveCount: state.liveCount, liveBots: state.liveBots)
    HStack(spacing: 6) {
      AlookMascotView(size: 18)
      if layout.showLiveCluster {
        HStack(spacing: 6) {
          Text("Live")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(onDarkSurface ? Color.white.opacity(0.92) : Color.primary)
          LiveAvatarChipsView(layout: layout, onDarkSurface: onDarkSurface, size: 18)
        }
        .privacySensitive()
      }
    }
  }
}

struct TasksCountPillView: View {
  let state: AlookLiveStatusContentState
  let onDarkSurface: Bool
  var compact: Bool = false

  var body: some View {
    let isAttention = state.needsYouCount > 0
    let label: String = {
      if isAttention {
        if compact || state.tasksCount <= state.needsYouCount {
          return "\(state.needsYouCount) needs you"
        }
        return "\(state.needsYouCount) needs you · \(state.tasksCount)"
      }
      if state.tasksCount > 0 {
        return "Tasks \(state.tasksCount)"
      }
      return "0 tasks"
    }()
    let fg: Color = isAttention
      ? (onDarkSurface ? LivePalette.amber : LivePalette.amberTextLight)
      : (onDarkSurface ? Color.white.opacity(0.76) : Color.secondary)
    let bg: Color = isAttention
      ? LivePalette.amber.opacity(onDarkSurface ? 0.18 : 0.16)
      : (onDarkSurface ? Color.white.opacity(0.10) : Color.black.opacity(0.06))

    Text(label)
      .font(.system(size: compact ? 10 : 11, weight: .semibold))
      .foregroundStyle(fg)
      .padding(.horizontal, compact ? 7 : 8)
      .padding(.vertical, compact ? 2.5 : 3)
      .background(Capsule().fill(bg))
      .lineLimit(1)
  }
}

struct LiveStatusRowsView: View {
  let state: AlookLiveStatusContentState
  let onDarkSurface: Bool

  var body: some View {
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    VStack(spacing: 6) {
      ForEach(Array(state.items.prefix(2).enumerated()), id: \.offset) { _, row in
        let isNeedsYou = row.kind == "needs_you" || row.accent == "amber"
        let isLiveBot = row.kind == "live_bot"
        let cleanSubtitle = alookLiveStatusSanitizedSubtitle(row.subtitle)
        let dotColor: Color = isNeedsYou
          ? LivePalette.amber
          : (isLiveBot ? LivePalette.emerald : Color.secondary.opacity(0.6))
        let rowBg: Color = isNeedsYou
          ? LivePalette.amber.opacity(onDarkSurface ? 0.12 : 0.11)
          : (onDarkSurface ? Color.white.opacity(0.07) : Color.black.opacity(0.04))

        Link(destination: alookLiveStatusDeepLinkURL(row.deepLink)) {
          HStack(spacing: 8) {
            Circle()
              .fill(dotColor)
              .frame(width: 6, height: 6)
            VStack(alignment: .leading, spacing: 1) {
              Text(row.title)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(onDarkSurface ? Color.white : Color.primary)
                .lineLimit(1)
              if !cleanSubtitle.isEmpty {
                Text(cleanSubtitle)
                  .font(.system(size: 11, weight: .regular))
                  .foregroundStyle(onDarkSurface ? Color.white.opacity(0.68) : Color.secondary)
                  .lineLimit(1)
              }
            }
            Spacer(minLength: 4)
            Text(alookLiveStatusRelativeTime(updatedAtMs: row.updatedAtMs, nowMs: nowMs))
              .font(.system(size: 10, weight: .medium, design: .rounded))
              .foregroundStyle(onDarkSurface ? Color.white.opacity(0.54) : Color.secondary)
            Image(systemName: "chevron.right")
              .font(.system(size: 9, weight: .semibold))
              .foregroundStyle(onDarkSurface ? Color.white.opacity(0.38) : Color.secondary.opacity(0.6))
          }
          .padding(.horizontal, 9)
          .padding(.vertical, 6)
          .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(rowBg))
        }
      }
    }
  }
}

private struct AlookLockScreenLiveView: View {
  @Environment(\.colorScheme) private var colorScheme
  let state: AlookLiveStatusContentState

  var body: some View {
    let isDark = colorScheme == .dark
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        LiveAvatarStackView(state: state, onDarkSurface: isDark)
        Spacer(minLength: 4)
        TasksCountPillView(state: state, onDarkSurface: isDark)
      }
      if !state.items.isEmpty {
        LiveStatusRowsView(state: state, onDarkSurface: isDark)
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .activityBackgroundTint(isDark ? LivePalette.darkCardBg : LivePalette.lightCardBg)
    .activitySystemActionForegroundColor(isDark ? .white : .primary)
  }
}

struct AlookLiveActivityWidget: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: AlookLiveStatusAttributes.self) { context in
      AlookLockScreenLiveView(state: context.state)
        .widgetURL(alookLiveStatusDeepLinkURL(context.state.items.first?.deepLink ?? alookOpenTasksPanelDeepLink))
    } dynamicIsland: { context in
      let state = context.state
      let isAttention = state.needsYouCount > 0
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          LiveAvatarStackView(state: state, onDarkSurface: true)
            .padding(.leading, 4)
        }
        DynamicIslandExpandedRegion(.trailing) {
          TasksCountPillView(state: state, onDarkSurface: true)
            .padding(.trailing, 4)
        }
        DynamicIslandExpandedRegion(.bottom) {
          if !state.items.isEmpty {
            LiveStatusRowsView(state: state, onDarkSurface: true)
              .padding(.top, 2)
          }
        }
      } compactLeading: {
        AlookMascotView(size: 16)
          .padding(.leading, 2)
      } compactTrailing: {
        DotMatrixLedView(count: state.liveCount, isAttention: isAttention, dotSize: 1.5)
          .padding(.trailing, 2)
      } minimal: {
        DotMatrixLedView(count: state.liveCount, isAttention: isAttention, dotSize: 1.35)
      }
      .widgetURL(alookLiveStatusDeepLinkURL(state.items.first?.deepLink ?? alookOpenTasksPanelDeepLink))
      .keylineTint(isAttention ? LivePalette.amber : LivePalette.emerald)
    }
  }
}
