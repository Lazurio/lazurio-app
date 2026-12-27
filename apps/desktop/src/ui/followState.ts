// A state the main process pushes on every change, and gives once when asked: the window subscribes
// first, then asks, so a change between is not lost. A change that arrives before the answer is
// newer than the answer, which the main process read earlier; the late answer must not replace it,
// or the window would keep showing the older state until the next change.
export const followState = <A>(
  subscribe: (listener: (state: A) => void) => () => void,
  current: () => Promise<A>,
  set: (state: A) => void,
): (() => void) => {
  let changed = false;
  const stop = subscribe((state) => {
    changed = true;
    set(state);
  });
  void current().then((state) => {
    if (!changed) set(state);
  });
  return stop;
};
