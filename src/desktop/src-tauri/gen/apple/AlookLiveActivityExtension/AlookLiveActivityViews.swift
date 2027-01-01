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

private extension Color {
  init(hex: UInt32, alpha: Double = 1.0) {
    self.init(
      red: Double((hex >> 16) & 0xFF) / 255.0,
      green: Double((hex >> 8) & 0xFF) / 255.0,
      blue: Double(hex & 0xFF) / 255.0,
      opacity: alpha
    )
  }
}

private extension AlookLiveActivityComboBand {
  private func palette(isDark: Bool) -> (stops: [UInt32], glowHex: UInt32, glowAlpha: Double) {
    switch (isDark, self) {
    case (true, .calm): ([0xD8E4FF, 0x93B4FF], 0x93B4FF, 0.18)
    case (true, .charged): ([0x5B7CFF, 0x7D98FF, 0xA5BEFF], 0x5B7CFF, 0.28)
    case (true, .ignition): ([0xF59E0B, 0xFB923C, 0x6D78FF, 0x60A5FA], 0xFB923C, 0.28)
    case (true, .solar): ([0xFB923C, 0xFBBF24, 0xA78BFA, 0x38BDF8], 0xA78BFA, 0.30)
    case (true, .surge): ([0xFDE047, 0xFB923C, 0xF472B6, 0xC084FC, 0x22D3EE], 0xF472B6, 0.32)
    case (true, .supercharge): ([0xFEF08A, 0xFB923C, 0xE879F9, 0xA78BFA, 0x67E8F9], 0xE879F9, 0.34)
    case (true, .liftoff): ([0xFFF7CC, 0xFB923C, 0xF472B6, 0xA78BFA, 0x67E8F9], 0x67E8F9, 0.36)
    case (false, .calm): ([0x2A241E, 0x3D67A8], 0x3D67A8, 0.09)
    case (false, .charged): ([0x34588F, 0x3D67A8, 0x5A83C6], 0x3D67A8, 0.14)
    case (false, .ignition): ([0xC2410C, 0xD97706, 0x4358B8, 0x2563EB], 0xD97706, 0.14)
    case (false, .solar): ([0xC2410C, 0xD97706, 0x7C3AED, 0x0284C7], 0x7C3AED, 0.13)
    case (false, .surge): ([0xB45309, 0xEA580C, 0xDB2777, 0x7C3AED, 0x0369A1], 0xDB2777, 0.13)
    case (false, .supercharge): ([0xB45309, 0xDC4508, 0xBE185D, 0x6D28D9, 0x0284C7], 0xBE185D, 0.14)
    case (false, .liftoff): ([0xC2570A, 0xDC2626, 0xA21CAF, 0x4F46E5, 0x0369A1], 0x4F46E5, 0.15)
    }
  }

  func stops(isDark: Bool) -> [Color] {
    palette(isDark: isDark).stops.map { Color(hex: $0) }
  }

  func glowColor(isDark: Bool) -> Color {
    let spec = palette(isDark: isDark)
    return Color(hex: spec.glowHex, alpha: spec.glowAlpha)
  }
}

private struct AlookLiveTheme {
  let isDark: Bool
  var cardBg: Color { isDark ? .black : LivePalette.lightCardBg }
  var fg: Color { Color(hex: isDark ? 0xEDEDED : 0x1F1A15) }
  var muted: Color { Color(hex: isDark ? 0x9E9E9E : 0x5A5041) }
  var wellBg: Color { Color(hex: isDark ? 0x111216 : 0xEFE7D8) }
  var amberFg: Color { isDark ? LivePalette.amber : Color(hex: 0x92400E) }
  var amberWash: Color { Color(hex: isDark ? 0xFBBF24 : 0xF59E0B, alpha: 0.11) }
}

private struct AlookComboLedView: View {
  let count: Int
  let dotSize: CGFloat
  let isDark: Bool

  private static let highSparks: [(CGFloat, CGFloat, CGFloat, Bool, Double)] = [
    (0.06, 0.18, 0.42, true, 0.92),
    (0.94, 0.14, 0.46, false, 0.95),
    (0.82, 0.04, 0.36, false, 0.80),
    (0.20, 0.05, 0.34, true, 0.82),
    (0.04, 0.62, 0.32, true, 0.68),
    (0.96, 0.56, 0.34, false, 0.72),
  ]
  private static let midSparks: [(CGFloat, CGFloat, CGFloat, Bool, Double)] = [
    (0.06, 0.22, 0.38, true, 0.88),
    (0.94, 0.16, 0.42, false, 0.90),
    (0.78, 0.05, 0.32, false, 0.75),
    (0.16, 0.08, 0.30, true, 0.72),
  ]
  private static let lowSparks: [(CGFloat, CGFloat, CGFloat, Bool, Double)] = [
    (0.94, 0.20, 0.36, true, 0.82),
    (0.08, 0.30, 0.30, false, 0.70),
  ]

  var body: some View {
    let safeCount = max(0, count)
    let isIdle = safeCount == 0
    let text = alookLiveStatusFormatCompactCount(safeCount)
    let glyphs = text.compactMap { alookLiveStatusDotGlyphs[$0] }
    let band = alookLiveActivityComboBand(for: safeCount)
    let stops = band.stops(isDark: isDark)
    let effectiveDot = text.count >= 3 ? dotSize * 0.78 : (text.count == 2 ? dotSize * 0.90 : dotSize)
    let step = effectiveDot + max(0.85, effectiveDot * 0.44)
    let glyphGap = max(2.0, effectiveDot * 1.05)
    let padX = safeCount >= 4 ? effectiveDot * 2.1 : effectiveDot * 0.55
    let padTop = safeCount >= 4 ? effectiveDot * 1.65 : effectiveDot * 0.45
    let padBot = effectiveDot * 0.45

    let cols = glyphs.reduce(0) { $0 + ($1.first?.count ?? 0) }
    let contentW = CGFloat(cols) * step - (step - effectiveDot) + CGFloat(max(0, glyphs.count - 1)) * glyphGap
    let totalW = max(effectiveDot * 3, contentW + padX * 2)
    let totalH = 6.0 * step + effectiveDot + padTop + padBot

    let unlit = isDark ? Color.white.opacity(0.085) : Color(hex: 0x1F1A15, alpha: 0.085)
    let idle = isDark ? Color.white.opacity(0.44) : Color(hex: 0x1F1A15, alpha: 0.42)
    let haloAlpha = isIdle ? 0.0 : (isDark ? (safeCount >= 12 ? 0.34 : 0.24) : (safeCount >= 12 ? 0.16 : 0.10))

    Canvas { context, size in
      let litShading: GraphicsContext.Shading = isIdle
        ? .color(idle)
        : .linearGradient(
          Gradient(colors: stops),
          startPoint: CGPoint(x: 0, y: size.height),
          endPoint: CGPoint(x: 0, y: 0)
        )

      if haloAlpha > 0 {
        var haloCtx = context
        haloCtx.opacity = haloAlpha
        var haloOx = padX
        let hr = effectiveDot * 0.92
        for glyph in glyphs {
          let gCols = glyph.first?.count ?? 0
          for (rowIdx, row) in glyph.enumerated() {
            for (colIdx, ch) in row.enumerated() where ch == "1" {
              let cx = haloOx + CGFloat(colIdx) * step + effectiveDot * 0.5
              let cy = padTop + CGFloat(rowIdx) * step + effectiveDot * 0.5
              let rect = CGRect(x: cx - hr, y: cy - hr, width: hr * 2, height: hr * 2)
              haloCtx.fill(Path(ellipseIn: rect), with: litShading)
            }
          }
          haloOx += CGFloat(gCols) * step + glyphGap
        }
      }

      var ox = padX
      for glyph in glyphs {
        let gCols = glyph.first?.count ?? 0
        for (rowIdx, row) in glyph.enumerated() {
          for (colIdx, ch) in row.enumerated() {
            let cx = ox + CGFloat(colIdx) * step + effectiveDot * 0.5
            let cy = padTop + CGFloat(rowIdx) * step + effectiveDot * 0.5
            if ch == "1" {
              let r = effectiveDot * 0.5
              let rect = CGRect(x: cx - r, y: cy - r, width: r * 2, height: r * 2)
              context.fill(Path(ellipseIn: rect), with: litShading)
            } else {
              let r = effectiveDot * 0.44
              let rect = CGRect(x: cx - r, y: cy - r, width: r * 2, height: r * 2)
              context.fill(Path(ellipseIn: rect), with: .color(unlit))
            }
          }
        }
        ox += CGFloat(gCols) * step + glyphGap
      }

      if safeCount >= 4 {
        let hot = stops.first ?? LivePalette.amber
        let crown = stops.last ?? LivePalette.emerald
        let sparks = safeCount >= 20 ? Self.highSparks : (safeCount >= 12 ? Self.midSparks : Self.lowSparks)
        for (xf, yf, rm, useHot, op) in sparks {
          let r = effectiveDot * rm
          let rect = CGRect(x: size.width * xf - r, y: size.height * yf - r, width: r * 2, height: r * 2)
          context.fill(Path(ellipseIn: rect), with: .color((useHot ? hot : crown).opacity(op)))
        }
      }
    }
    .frame(width: totalW, height: totalH)
    .accessibilityLabel("\(safeCount) active")
  }
}

private struct AlookBlockedLedGlyphView: View {
  let size: CGFloat
  let isDark: Bool

  private static let matrix: [String] = [
    "0011100", "0011100", "0011100", "0011100", "0000000", "0011100", "0011100",
  ]

  var body: some View {
    let lit = isDark ? LivePalette.amber : Color(hex: 0xC86A04)
    let glow = Color(hex: 0xF59E0B)
    let unlit = isDark ? LivePalette.amber.opacity(0.12) : Color(hex: 0xC86A04, alpha: 0.13)

    Canvas { context, canvasSize in
      let pitch = (min(canvasSize.width, canvasSize.height) - 2) / 7.2
      let r = pitch * 0.38
      let haloR = r * 1.5
      let center = CGPoint(x: canvasSize.width * 0.5, y: canvasSize.height * 0.5)
      context.fill(
        Path(ellipseIn: CGRect(origin: .zero, size: canvasSize)),
        with: .radialGradient(
          Gradient(colors: [glow.opacity(isDark ? 0.38 : 0.22), glow.opacity(0)]),
          center: center,
          startRadius: 0,
          endRadius: canvasSize.width * 0.56
        )
      )
      for (ry, row) in Self.matrix.enumerated() {
        for (cx, ch) in row.enumerated() {
          let px = 1 + CGFloat(cx) * pitch + r
          let py = 1 + CGFloat(ry) * pitch + r
          if ch == "1" {
            let hRect = CGRect(x: px - haloR, y: py - haloR, width: haloR * 2, height: haloR * 2)
            context.fill(Path(ellipseIn: hRect), with: .color(glow.opacity(isDark ? 0.36 : 0.24)))
            context.fill(Path(ellipseIn: CGRect(x: px - r, y: py - r, width: r * 2, height: r * 2)), with: .color(lit))
          } else {
            let ur = r * 0.78
            let rect = CGRect(x: px - ur, y: py - ur, width: ur * 2, height: ur * 2)
            context.fill(Path(ellipseIn: rect), with: .color(unlit))
          }
        }
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

private struct AlookDotGridBackground: View {
  let isDark: Bool

  var body: some View {
    Canvas { context, size in
      let dotColor = isDark ? Color.white.opacity(0.055) : Color(hex: 0xB4A284, alpha: 0.28)
      var y: CGFloat = 5
      while y < size.height {
        var x: CGFloat = 5
        while x < size.width {
          let rect = CGRect(x: x - 0.85, y: y - 0.85, width: 1.7, height: 1.7)
          context.fill(Path(ellipseIn: rect), with: .color(dotColor))
          x += 10
        }
        y += 10
      }
    }
    .allowsHitTesting(false)
  }
}

private struct AlookComboMonolithView: View {
  let liveCount: Int
  let theme: AlookLiveTheme
  var width: CGFloat = 82
  var compact: Bool = false

  var body: some View {
    let glow = liveCount > 0 ? alookLiveActivityComboBand(for: liveCount).glowColor(isDark: theme.isDark) : .clear
    let dotSize: CGFloat = compact
      ? (liveCount >= 10 ? 3.05 : 3.45)
      : (liveCount >= 10 ? 3.35 : 3.85)
    let radius: CGFloat = compact ? 15 : 16

    AlookComboLedView(count: liveCount, dotSize: dotSize, isDark: theme.isDark)
      .padding(.horizontal, 6)
      .padding(.vertical, 10)
      .frame(width: width)
      .frame(maxHeight: .infinity)
      .background {
        RoundedRectangle(cornerRadius: radius, style: .continuous).fill(theme.wellBg)
        RadialGradient(colors: [glow, .clear], center: .center, startRadius: 0, endRadius: compact ? 40 : 48)
      }
      .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
      .privacySensitive()
  }
}

private struct AlookRunningTickerBarView: View {
  let liveCount: Int
  let revision: Int64
  let theme: AlookLiveTheme
  var compact: Bool = false

  var body: some View {
    let glow = liveCount > 0 ? alookLiveActivityComboBand(for: liveCount).glowColor(isDark: theme.isDark) : .clear
    let isIdle = liveCount == 0
    let title = isIdle ? "Alook" : alookLiveActivityRunningWord(revision: revision)

    HStack(spacing: 12) {
      HStack(spacing: compact ? 10 : 11) {
        AlookMascotView(size: compact ? 23 : 26)
        Text(title)
          .font(.custom(alookLiveActivityBrandFontName, size: compact ? 23 : 25))
          .foregroundStyle(isIdle ? theme.muted : theme.fg)
          .lineLimit(1)
          .padding(.bottom, 1)
      }

      Spacer(minLength: 4)

      AlookComboLedView(count: liveCount, dotSize: compact ? 2.85 : 3.15, isDark: theme.isDark)
        .padding(.horizontal, compact ? 14 : 15)
        .padding(.vertical, compact ? 6 : 7)
        .frame(minWidth: compact ? 66 : 72)
        .background {
          RoundedRectangle(cornerRadius: 14, style: .continuous).fill(theme.wellBg)
          RadialGradient(colors: [glow, .clear], center: .center, startRadius: 0, endRadius: 38)
        }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .privacySensitive()
    }
  }
}

private struct AlookBlockedEventRowsView: View {
  let items: [AlookLiveStatusRow]
  let needsYouCount: Int
  let theme: AlookLiveTheme
  var compact: Bool = false

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      if items.isEmpty {
        Link(destination: alookLiveStatusDeepLinkURL(alookOpenTasksPanelDeepLink)) {
          Text(needsYouCount == 1 ? "1 event waiting on you" : "\(needsYouCount) events waiting on you")
            .font(.system(size: compact ? 12 : 12.5, weight: .semibold))
            .foregroundStyle(theme.fg)
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(theme.amberWash))
        }
      } else {
        let isTwo = items.count >= 2
        ForEach(Array(items.enumerated()), id: \.offset) { _, row in
          let cleanSubtitle = alookLiveStatusSanitizedSubtitle(row.subtitle)
          Link(destination: alookLiveStatusDeepLinkURL(row.deepLink)) {
            Group {
              if isTwo {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                  Text(row.title)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(theme.fg)
                    .layoutPriority(1)
                  if !cleanSubtitle.isEmpty {
                    Text(cleanSubtitle)
                      .font(.system(size: 12, weight: .regular))
                      .foregroundStyle(theme.muted)
                  }
                }
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
              } else {
                VStack(alignment: .leading, spacing: 2) {
                  Text(row.title)
                    .font(.system(size: compact ? 12.5 : 13.5, weight: .semibold))
                    .foregroundStyle(theme.fg)
                    .lineLimit(1)
                  if !cleanSubtitle.isEmpty {
                    Text(cleanSubtitle)
                      .font(.system(size: compact ? 11.5 : 12, weight: .regular))
                      .foregroundStyle(theme.muted)
                      .lineLimit(1)
                  }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 11)
                .padding(.vertical, compact ? 7.5 : 8.5)
              }
            }
            .background(RoundedRectangle(cornerRadius: isTwo ? 10 : 12, style: .continuous).fill(theme.amberWash))
          }
        }
      }
    }
  }
}

private struct AlookLockScreenLiveView: View {
  @Environment(\.colorScheme) private var colorScheme
  let state: AlookLiveStatusContentState

  var body: some View {
    let theme = AlookLiveTheme(isDark: colorScheme == .dark)
    let blockedItems = alookLiveActivityBlockedByYouItems(state)
    let hasBlocked = state.needsYouCount > 0 || !blockedItems.isEmpty

    Group {
      if !hasBlocked {
        AlookRunningTickerBarView(liveCount: state.liveCount, revision: state.revision, theme: theme)
          .padding(.horizontal, 14)
          .padding(.vertical, 10)
      } else {
        let needsCount = max(state.needsYouCount, blockedItems.count)
        let eyebrow = needsCount > 1 ? "Needs you · \(needsCount)" : "Needs you"

        HStack(alignment: .center, spacing: 12) {
          AlookComboMonolithView(liveCount: state.liveCount, theme: theme)

          VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
              AlookBlockedLedGlyphView(size: 14, isDark: theme.isDark)
              Text(eyebrow)
                .font(.custom(alookLiveActivityBrandFontName, size: 19.5))
                .foregroundStyle(theme.amberFg)
                .lineLimit(1)
                .padding(.bottom, 1)
            }
            .padding(.leading, 2)

            AlookBlockedEventRowsView(items: blockedItems, needsYouCount: needsCount, theme: theme)
              .privacySensitive()
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
      }
    }
    .frame(maxWidth: .infinity)
    .dynamicTypeSize(...DynamicTypeSize.large)
    .background {
      theme.cardBg
      AlookDotGridBackground(isDark: theme.isDark)
    }
    .activityBackgroundTint(theme.cardBg)
    .activitySystemActionForegroundColor(theme.isDark ? .white : .primary)
  }
}

struct AlookLiveActivityWidget: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: AlookLiveStatusAttributes.self) { context in
      let blockedFirst = alookLiveActivityBlockedByYouItems(context.state).first?.deepLink
      AlookLockScreenLiveView(state: context.state)
        .widgetURL(alookLiveStatusDeepLinkURL(blockedFirst ?? alookOpenTasksPanelDeepLink))
    } dynamicIsland: { context in
      let state = context.state
      let isAttention = state.needsYouCount > 0
      let isWorkingIdle = state.liveCount == 0
      let blockedItems = alookLiveActivityBlockedByYouItems(state)
      let hasBlocked = isAttention || !blockedItems.isEmpty
      let needsCount = max(state.needsYouCount, blockedItems.count)
      let needsTitle = needsCount > 1 ? "Needs you · \(needsCount)" : "Needs you"
      let darkTheme = AlookLiveTheme(isDark: true)

      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          if hasBlocked {
            HStack(spacing: 6) {
              AlookMascotView(size: 18)
              Text("Alook")
                .font(.custom(alookLiveActivityBrandFontName, size: 18))
                .foregroundStyle(darkTheme.muted)
                .lineLimit(1)
            }
            .dynamicTypeSize(...DynamicTypeSize.large)
            .padding(.leading, 4)
          }
        }
        DynamicIslandExpandedRegion(.trailing) {
          if hasBlocked {
            HStack(spacing: 5) {
              AlookBlockedLedGlyphView(size: 13, isDark: true)
              Text(needsTitle)
                .font(.custom(alookLiveActivityBrandFontName, size: 18))
                .foregroundStyle(LivePalette.amber)
                .lineLimit(1)
            }
            .dynamicTypeSize(...DynamicTypeSize.large)
            .padding(.trailing, 4)
          }
        }
        DynamicIslandExpandedRegion(.bottom) {
          if hasBlocked {
            HStack(alignment: .center, spacing: 10) {
              AlookComboMonolithView(
                liveCount: state.liveCount,
                theme: darkTheme,
                width: 76,
                compact: true
              )
              AlookBlockedEventRowsView(
                items: blockedItems,
                needsYouCount: needsCount,
                theme: darkTheme,
                compact: true
              )
              .privacySensitive()
            }
            .fixedSize(horizontal: false, vertical: true)
            .dynamicTypeSize(...DynamicTypeSize.large)
            .padding(.top, 4)
          } else {
            AlookRunningTickerBarView(
              liveCount: state.liveCount,
              revision: state.revision,
              theme: darkTheme,
              compact: true
            )
            .dynamicTypeSize(...DynamicTypeSize.large)
            .padding(.horizontal, 4)
            .padding(.top, 2)
          }
        }
      } compactLeading: {
        AlookMascotView(size: 16)
          .padding(.leading, 2)
      } compactTrailing: {
        DotMatrixLedView(count: state.liveCount, isAttention: isAttention, dotSize: 1.5, isIdle: isWorkingIdle)
          .padding(.trailing, 2)
      } minimal: {
        DotMatrixLedView(count: state.liveCount, isAttention: isAttention, dotSize: 1.35, isIdle: isWorkingIdle)
      }
      .widgetURL(alookLiveStatusDeepLinkURL(blockedItems.first?.deepLink ?? alookOpenTasksPanelDeepLink))
      .keylineTint(isAttention ? LivePalette.amber : LivePalette.emerald)
    }
  }
}
