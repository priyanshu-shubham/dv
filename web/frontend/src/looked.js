// When the reader last had the Board on screen, on any device, kept with the
// repository: the phone's "since you looked" is what moved after it.
import { useEffect, useState } from "react";
import { readPref, setPref } from "./prefs.js";

const KEY = "board:lookedAt";
const MARK_MS = 60_000;
// Away this long, the page coming back is a new look; a glance at another tab
// or app isn't, or what landed would be gone on return.
const AWAY_MS = 10 * 60_000;

// useLookedAt records the Board as looked at while shown, and returns when it
// had last been looked at before this look began, "" if never.
export function useLookedAt(shown) {
  const [since, setSince] = useState(() => readPref("repo", KEY, ""));
  useEffect(() => {
    if (!shown) return;
    let hiddenAt = 0;
    const mark = () => setPref("repo", KEY, new Date().toISOString(), "");
    const look = () => {
      if (document.visibilityState !== "visible") {
        hiddenAt = Date.now();
        return mark();
      }
      if (hiddenAt && Date.now() - hiddenAt > AWAY_MS) setSince(readPref("repo", KEY, ""));
      mark();
    };
    mark();
    const tick = setInterval(() => document.visibilityState === "visible" && mark(), MARK_MS);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(tick);
      document.removeEventListener("visibilitychange", look);
      mark();
    };
  }, [shown]);
  return since;
}
