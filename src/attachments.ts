import type { ImageAttachment } from "./protocol";

const TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_IMAGES = 5;
const MAX_MB = 20;

/** Picks the files a message can carry, given how many images it already has, and says why the others were left out. */
export function admit<T extends { name: string; type: string; size: number }>(attached: number, files: T[]): { admitted: T[]; problems: string[] } {
	const admitted: T[] = [];
	const problems: string[] = [];
	for (const file of files) {
		if (!TYPES.includes(file.type)) problems.push(`${file.name} isn't a PNG, JPEG, GIF or WebP image.`);
		else if (file.size > MAX_MB * 1024 * 1024) problems.push(`${file.name} is larger than ${MAX_MB} MB.`);
		else if (attached + admitted.length >= MAX_IMAGES) problems.push(`${file.name} wasn't added: a message takes at most ${MAX_IMAGES} images.`);
		else admitted.push(file);
	}
	return { admitted, problems };
}

export function dataUrl({ mimeType, data }: ImageAttachment): string {
	return `data:${mimeType};base64,${data}`;
}
