/** Images crossing between AHP and pi. */

/** Normalizes MIME values at the AHP/pi image boundary. */
export function normalizeImageMimeType(mimeType: string): string | undefined {
	const base = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
	if (!base.startsWith("image/")) {
		return undefined;
	}
	return base === "image/jpg" ? "image/jpeg" : base;
}

/** The images among pi's content blocks, such as a user message's or a tool result's, with AHP's MIME types. */
export function piImages(content: unknown): { data: string; contentType: string }[] {
	if (!Array.isArray(content)) {
		return [];
	}
	return content.flatMap((block) => {
		const { type, data, mimeType } = (block ?? {}) as { type?: unknown; data?: unknown; mimeType?: unknown };
		const contentType = type === "image" && typeof mimeType === "string" ? normalizeImageMimeType(mimeType) : undefined;
		return contentType && typeof data === "string" ? [{ data, contentType }] : [];
	});
}
