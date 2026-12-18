import assert from "node:assert/strict";
import { it } from "node:test";
import { piImages } from "../src/pi/image-mime.ts";

it("takes the images from pi's content, with the MIME types AHP uses", () => {
	assert.deepEqual(
		piImages([
			{ type: "text", text: "Read image file [image/jpeg]" },
			{ type: "image", data: "AAAA", mimeType: "Image/JPG; quality=90" },
			{ type: "image", data: "BBBB", mimeType: "application/pdf" },
			{ type: "image", mimeType: "image/png" },
			{ type: "image", data: "CCCC", mimeType: "image/png" },
		]),
		[
			{ data: "AAAA", contentType: "image/jpeg" },
			{ data: "CCCC", contentType: "image/png" },
		],
	);
});
