/**
 * Calls `onLine` with each LF-terminated line of the chunks given to the returned function. JSON strings may contain
 * U+2028/U+2029, which readline would split on. Only new text is searched: a message with images spans many chunks.
 */
export function splitLines(onLine: (line: string) => void): (chunk: string) => void {
	let partial: string[] = [];
	return (chunk) => {
		const [end, ...starts] = chunk.split("\n") as [string, ...string[]];
		partial.push(end);
		for (const start of starts) {
			const line = partial.join("");
			partial = [start];
			onLine(line);
		}
	};
}
