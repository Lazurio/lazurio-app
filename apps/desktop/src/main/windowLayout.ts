export const LOCAL_COLUMN_WIDTH = 360;
// Below this window width the status panel takes the full window instead of squeezing the page
// beside a 360 px column.
export const STATUS_FULL_BELOW_WIDTH = 640;
export const STRIP_HEIGHT = 40;

interface WindowLayoutInput {
  readonly width: number;
  readonly height: number;
  readonly hasPage: boolean;
  readonly statusShown: boolean;
  readonly labelShown: boolean;
  readonly bubbleHeight: number;
}

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface WindowLayout {
  readonly column: number;
  readonly pageWidth: number;
  readonly statusFullWidth: boolean;
  readonly localVisible: boolean;
  readonly stripVisible: boolean;
  readonly pageVisible: boolean;
  readonly bubbleRoom: number;
  readonly stripBounds: Rect;
  readonly localBounds: Rect;
  readonly pageBounds: Rect;
}

export const windowLayout = (input: WindowLayoutInput): WindowLayout => {
  const { width, height, hasPage, statusShown, labelShown, bubbleHeight } = input;
  const localVisible = !hasPage || statusShown;
  const statusFullWidth = hasPage && statusShown && width < STATUS_FULL_BELOW_WIDTH;
  const column = !hasPage
    ? width
    : statusFullWidth
      ? width
      : statusShown
        ? Math.min(LOCAL_COLUMN_WIDTH, width)
        : 0;
  const pageWidth = Math.max(0, width - column);
  const pageVisible = hasPage && pageWidth > 0;
  const stripHeight = pageVisible || (!hasPage && labelShown) ? Math.min(STRIP_HEIGHT, height) : 0;
  const stripVisible = stripHeight > 0;
  const stripView = stripVisible ? Math.min(height, stripHeight + bubbleHeight) : 0;
  const bubbleRoom = Math.max(0, height - stripHeight);
  const columnTop = hasPage ? 0 : stripHeight;
  return {
    column,
    pageWidth,
    statusFullWidth,
    localVisible,
    stripVisible,
    pageVisible,
    bubbleRoom,
    stripBounds: hasPage
      ? { x: column, y: 0, width: pageWidth, height: stripView }
      : { x: 0, y: 0, width, height: stripView },
    localBounds: { x: 0, y: columnTop, width: column, height: Math.max(0, height - columnTop) },
    pageBounds: {
      x: column,
      y: stripHeight,
      width: pageWidth,
      height: Math.max(0, height - stripHeight),
    },
  };
};
