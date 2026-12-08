import AppKit
import SwiftUI

/// The menu-bar app: an icon that opens the publisher, a drop window that stays open
/// while files are dragged from Finder, and Settings. No Dock icon (LSUIElement).
/// Opening the app (a double-click on it or its Desktop link) shows the drop window,
/// at launch and again while it runs: the menu-bar icon alone is easy to miss, and
/// macOS can hide it when the menu bar is full.
@main
struct LSCPublisherApp: App {
    @NSApplicationDelegateAdaptor(OpenOnLaunch.self) private var opener
    @State private var model = PublisherModel()

    init() {
        // Run straight from `swift run` (no Info.plist), it would get a Dock icon.
        NSApplication.shared.setActivationPolicy(.accessory)
    }

    var body: some Scene {
        // Declared first, so SwiftUI shows it at launch (it opens the first window scene).
        Window("LSC Publisher", id: "drop") {
            PublisherView(model: model, inMenu: false)
                .onAppear { NSApp.activate() } // in front, not behind the app it was opened from
        }
        .windowResizability(.contentSize)
        .defaultPosition(.topTrailing)

        MenuBarExtra {
            PublisherView(model: model, inMenu: true)
        } label: {
            Image(systemName: menuIcon)
        }
        .menuBarExtraStyle(.window)

        Settings {
            SettingsView(model: model)
        }
    }

    private var menuIcon: String {
        switch model.job {
        case .running: return "arrow.up.circle.fill"
        case .done: return "checkmark.circle"
        case .failed: return "exclamationmark.triangle"
        default: return "arrow.up.circle"
        }
    }
}

/// Opening the app again while it runs (a double-click with no window showing) brings
/// the drop window back and to the front; SwiftUI reopens the first window scene when
/// this answers true.
final class OpenOnLaunch: NSObject, NSApplicationDelegate {
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        NSApp.activate()
        return true
    }
}
