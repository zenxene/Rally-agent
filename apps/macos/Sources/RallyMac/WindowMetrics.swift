import Foundation

/// Single source for the main window's first-open size, minimum size and
/// the traffic-light safe area. Tests assert these values so a layout
/// tweak cannot silently shrink the three-column workspace again.
enum WindowMetrics {
    static let defaultWidth: CGFloat = 1280
    static let defaultHeight: CGFloat = 820
    static let minWidth: CGFloat = 1080
    static let minHeight: CGFloat = 680
    /// Traffic lights start at x=12 and the third ends near x=70.
    static let trafficLightReserve: CGFloat = 78
    static let trafficLightReserveFullScreen: CGFloat = 8
}
