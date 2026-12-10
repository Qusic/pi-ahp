/** Only a leading, exact command is special; paths and ordinary prose are untouched. */
export function parseCompact(text: string): { instructions: string | undefined } | undefined {
	const match = /^\/compact(?:\s+([\s\S]*))?$/u.exec(text.trimEnd());
	return match ? { instructions: match[1]?.trim() || undefined } : undefined;
}
