// Asks the plugin again and again while a screen is on show, and not while it is hidden or closed.
import { useEffect, useRef, type RefObject } from "react";
import type { View } from "react-native";

/** How often a screen that is not on show looks whether it is again. It asks the plugin nothing. */
export const HIDDEN_POLL_MS = 2000;

/**
 * `ask` puts one question and returns the wait before the next. It gets `open`, false once the screen
 * is closed: an answer that arrives then is to be dropped. It must not throw.
 */
export function usePolling(root: RefObject<View | null>, ask: (open: () => boolean) => Promise<number>) {
  // The loop below starts once and asks through whatever the app last gave.
  const latest = useRef(ask);
  latest.current = ask;
  useEffect(() => {
    let open = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The next question is set only once this one is answered, so they never pile up.
    const next = async () => {
      const delay = await latest.current(() => open);
      if (open) timer = setTimeout(nextIfShown, delay);
    };
    // The app keeps a screen mounted after you go elsewhere and only hides it, so unmounting is not
    // enough: a hidden view measures as nothing. The SDK gives a screen no focus signal.
    const nextIfShown = () => {
      const view = root.current;
      if (!view) return void next();
      view.measureInWindow((_x, _y, width, height) => {
        if (!open) return;
        if (width > 0 && height > 0) void next();
        else timer = setTimeout(nextIfShown, HIDDEN_POLL_MS);
      });
    };
    void next();
    return () => {
      open = false;
      clearTimeout(timer);
    };
  }, []);
}
