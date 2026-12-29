/**
 * Loaded into pi only for sessions whose context Tiny manages. pi compacts on its own 16k tokens before the
 * window ends, which for a small window is before Tiny's target. Overflow recovery and /compact still work.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("session_before_compact", (event) => (event.reason === "threshold" ? { cancel: true } : undefined));
}
