import SwiftUI
import UIKit

/// Opens „Výsledek zkoušky“ when a finger, or a Mac's pointer, rests at the top edge of the app for
/// three seconds. Nothing on the screen tells of it: most people who get the trial should see the app
/// as it will be. The page below gets the touch as well.
struct HiddenResult: UIViewRepresentable {
    let open: @MainActor () -> Void

    func makeCoordinator() -> Hold { Hold(open) }

    func makeUIView(context: Context) -> Place {
        let place = Place()
        place.hold = context.coordinator
        return place
    }

    func updateUIView(_ place: Place, context: Context) { context.coordinator.open = open }

    /// Only tells when the window is there: the gesture belongs to the whole of it.
    final class Place: UIView {
        var hold: Hold?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            hold?.move(to: window)
        }
    }

    @MainActor
    final class Hold: NSObject, UIGestureRecognizerDelegate {
        var open: @MainActor () -> Void
        private let press = UILongPressGestureRecognizer()
        private static let height = 48.0

        init(_ open: @escaping @MainActor () -> Void) {
            self.open = open
            super.init()
            press.minimumPressDuration = 3
            press.allowableMovement = 20
            press.cancelsTouchesInView = false
            press.delegate = self
            press.addTarget(self, action: #selector(held))
        }

        func move(to window: UIWindow?) {
            press.view?.removeGestureRecognizer(press)
            window?.addGestureRecognizer(press)
        }

        @objc private func held() {
            if press.state == .began { open() }
        }

        func gestureRecognizer(_ press: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard let window = press.view else { return false }
            return touch.location(in: window).y < window.safeAreaInsets.top + Self.height
        }

        func gestureRecognizer(
            _ press: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
        ) -> Bool { true }
    }
}
