import { Notice, setIcon } from "obsidian";
import { admit, dataUrl } from "./attachments";
import type { ImageAttachment } from "./protocol";

interface Attached {
	name: string;
	content: Promise<ImageAttachment>;
}

/** The images pasted or dropped into the message box, shown above it until they are sent. */
export class ImageTray {
	private images: Attached[] = [];
	private readonly el: HTMLElement;

	constructor(composer: HTMLElement) {
		this.el = composer.createDiv({ cls: "pi-agent-images", attr: { "aria-label": "Attached images" } });
		composer.addEventListener("paste", (event) => {
			const data = event.clipboardData;
			if (!data || data.files.length === 0) return;
			// Office apps put a picture of the copied text beside it, as HTML and plain text. An image copied in a browser has only HTML, a file only its name.
			if (data.types.includes("text/html") && data.types.includes("text/plain")) return;
			event.preventDefault();
			this.add([...data.files]);
		});
		composer.addEventListener("dragover", (event) => {
			if (!event.dataTransfer?.types.includes("Files")) return;
			event.preventDefault();
			event.stopPropagation();
			event.dataTransfer.dropEffect = "copy";
			composer.addClass("is-dropping");
		});
		composer.addEventListener("dragleave", () => composer.removeClass("is-dropping"));
		composer.addEventListener("drop", (event) => {
			composer.removeClass("is-dropping");
			const files = [...(event.dataTransfer?.files ?? [])];
			if (files.length === 0) return;
			event.preventDefault();
			event.stopPropagation();
			this.add(files);
		});
	}

	get empty(): boolean {
		return this.images.length === 0;
	}

	/** Hands over the images and clears the tray. */
	take(): Attached[] {
		const taken = this.images;
		this.images = [];
		this.render();
		return taken;
	}

	/** Puts back images whose message wasn't sent. */
	restore(images: Attached[]): void {
		this.images = [...images, ...this.images];
		this.render();
	}

	private add(files: File[]): void {
		const { admitted, problems } = admit(this.images.length, files);
		if (problems.length > 0) new Notice(`pi: ${problems.join("\n")}`);
		for (const file of admitted) {
			// Read now: macOS deletes the file behind a screenshot's floating thumbnail soon after the drop.
			const image: Attached = { name: file.name, content: read(file) };
			this.images.push(image);
			image.content.catch((error: Error) => {
				this.remove(image);
				new Notice(`pi: couldn't read ${file.name}: ${error.message}`);
			});
		}
		this.render();
	}

	private remove(image: Attached): void {
		this.images = this.images.filter((each) => each !== image);
		this.render();
	}

	private render(): void {
		this.el.empty();
		for (const image of this.images) {
			const item = this.el.createDiv("pi-agent-image");
			const img = item.createEl("img", { attr: { alt: image.name } });
			void image.content.then((content) => (img.src = dataUrl(content))).catch(() => undefined);
			const button = item.createEl("button", { cls: "clickable-icon", attr: { "aria-label": `Remove ${image.name}` } });
			setIcon(button, "x");
			button.onclick = () => this.remove(image);
		}
	}
}

async function read(file: File): Promise<ImageAttachment> {
	return { mimeType: file.type, data: Buffer.from(await file.arrayBuffer()).toString("base64") };
}
