/**
 * A list of choices where the user can also just start typing an answer of their own.
 * This runs inside pi, so it imports nothing: `tui` is pi's own @earendil-works/pi-tui.
 *
 * done gets { choice }, { text }, or undefined on Esc. With text typed, Esc clears that first.
 */
export function choices({ Editor, getKeybindings, wrapTextWithAnsi }, { title, options, hint }, screen, theme, done) {
	const paint = (color) => (text) => theme.fg(color, text);
	const editor = new Editor(screen, {
		borderColor: paint("accent"),
		selectList: { selectedPrefix: paint("accent"), selectedText: paint("accent"), description: paint("muted"), scrollInfo: paint("dim"), noMatch: paint("warning") },
	});
	editor.onSubmit = (text) => text.trim() && done({ text: text.trim() });
	// The last row is the text field.
	const typing = options.length;
	let row = 0;

	return {
		get focused() {
			return editor.focused;
		},
		set focused(value) {
			editor.focused = value;
		},
		invalidate: () => editor.invalidate(),
		handleInput(key) {
			const is = (name) => getKeybindings().matches(key, `tui.select.${name}`);
			const empty = !editor.getText();
			if (is("cancel")) {
				if (empty) return done(undefined);
				editor.setText("");
			} else if (empty && is("up")) row = Math.max(0, row - 1);
			else if (empty && is("down")) row = Math.min(typing, row + 1);
			else if (empty && is("confirm")) {
				if (row < typing) return done({ choice: options[row] });
			} else {
				editor.handleInput(key);
				if (editor.getText()) row = typing;
			}
			screen.requestRender();
		},
		render(width) {
			const wrap = (text, first = " ", next = " ") => wrapTextWithAnsi(text, Math.max(1, width - first.length)).map((line, i) => (i ? next : first) + line);
			const mark = (i) => (i === row ? " → " : "   ");
			const rule = theme.fg("accent", "─".repeat(Math.max(1, width)));
			const keys = editor.getText() ? "Enter sends it  Shift+Enter adds a line  Esc clears it" : "↑↓ choose  Enter select  Esc pause  or just start typing";
			return [
				rule,
				...wrap(theme.fg("accent", theme.bold(title))),
				"",
				...[...options, hint].flatMap((option, i) => wrap(theme.fg(i === row ? "accent" : "text", option), mark(i), "   ")),
				...(row === typing ? editor.render(Math.max(1, width - 3)).map((line) => `   ${line}`) : []),
				"",
				...wrap(theme.fg("dim", keys)),
				rule,
			];
		},
	};
}
