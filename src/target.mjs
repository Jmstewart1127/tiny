/** When a session should be refreshed. Used by the runner and inside pi, so it imports nothing. */
export const DEFAULT_TARGET = "85%";
export const MIN_TARGET = 4000;
/** Above this, one large tool result can fill the window before Tiny can act. */
const MAX_PERCENT = 90;

/** Null, a number of tokens, or a share such as "70%". Returns what is wrong with it, if anything. */
export function targetError(target) {
	if (target === null || target === undefined) return;
	const percent = /^(\d+)%$/.exec(target)?.[1];
	if (percent) return percent >= 10 && percent <= MAX_PERCENT ? undefined : `must be between 10% and ${MAX_PERCENT}%`;
	if (!(typeof target === "number" && target >= MIN_TARGET)) return `must be a share of the window such as "70%", or at least ${MIN_TARGET} tokens`;
}

/** The target in tokens for one window. A number of tokens may be too big for it, so it is cut to the default share. */
export function targetTokens(target, window) {
	const share = (percent) => Math.floor((window * parseInt(percent, 10)) / 100);
	return typeof target === "number" ? Math.min(target, share(DEFAULT_TARGET)) : share(target ?? DEFAULT_TARGET);
}
