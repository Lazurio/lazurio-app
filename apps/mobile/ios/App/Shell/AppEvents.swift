import Foundation

/// What the app tells whoever watches it from outside, which is only the trial (Trial/). It is told
/// what happened and never where: no address, name or content passes through here.
@MainActor
protocol AppEvents: AnyObject {
    /// The person opened the app and nothing of it runs yet.
    func launching()
    /// The app knows its first network and the node is about to start.
    func launched(_ kind: NetworkKind)
    func leftFront(_ kind: NetworkKind)
    /// Called before the app itself acts on its return.
    func returnedToFront(awayMillis: Int64, _ kind: NetworkKind)
    func networkChanged(_ kind: NetworkKind, inFront: Bool)
    func nodeChanged(_ status: NodeStatus)
    /// The app's own attempt after a return reached the Environment.
    func reachedAfterReturn()
    /// The attempt failed and the app starts the node again.
    func nodeRenewed()
    /// `code` is NSURLError's or CFNetwork's number.
    func pageFailed(_ code: Int)
    func pageProcessGone()
}
