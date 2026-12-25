import { expect, it } from "vitest";
import { admit } from "../src/attachments";

const file = (name: string, type: string, size = 10) => ({ name, type, size });

it("admits supported images up to what a message takes, and says why others are left out", () => {
	const { admitted, problems } = admit(3, [
		file("a.png", "image/png"),
		file("b.svg", "image/svg+xml"),
		file("huge.png", "image/png", 20 * 1024 * 1024 + 1),
		file("c.jpg", "image/jpeg"),
		file("d.webp", "image/webp"),
	]);

	expect(admitted.map(({ name }) => name)).toEqual(["a.png", "c.jpg"]);
	expect(problems).toEqual([
		"b.svg isn't a PNG, JPEG, GIF or WebP image.",
		"huge.png is larger than 20 MB.",
		"d.webp wasn't added: a message takes at most 5 images.",
	]);
});
