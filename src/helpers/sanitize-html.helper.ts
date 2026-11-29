/**
 * @info - Rich-text cleaning for every field stored as HTML. Mirrors the frontend allow-list
 * in `hive-frontend/src/lib/sanitize.ts`: a body must render the same after a store round
 * trip, so the two lists move together. The backend does not assume the frontend sanitized:
 * a request can be made without it, and stored HTML outlives any client.
 */
import sanitize from "sanitize-html";

/** @info - Library defaults, plus `<img>`: TipTap starter-kit (headings, lists, quotes,
 * inline and fenced code), link and image extensions, and CodeBlockLowlight's
 * `<span class="hljs-*">` tokens. Nothing that can execute or frame is in the list. */
const ALLOWED_TAGS = [...sanitize.defaults.allowedTags, "img"];

const ALLOWED_ATTRIBUTES: sanitize.IOptions["allowedAttributes"] = {
	...sanitize.defaults.allowedAttributes,
	a: ["href", "name", "target", "rel", "title"],
	img: ["src", "srcset", "alt", "title", "width", "height", "loading"],
};

/** @info - The only classes the editor sets (RichTextEditor.tsx): the link mark, the code
 * block container, `language-*` on the code node, and lowlight's `hljs-*` tokens. A body that
 * could name any class could restyle the page around it. */
const ALLOWED_CLASSES: sanitize.IOptions["allowedClasses"] = {
	a: ["text-primary", "underline", "cursor-pointer"],
	pre: ["rounded-lg", "text-sm", "language-*"],
	code: ["language-*", "hljs", "hljs-*"],
	span: ["hljs", "hljs-*"],
};

/** @info - The same test the frontend uses (src/lib/sanitize.ts): a body with no tag in it is
 * plain text, and plain text is escaped at render. Running the parser on it here stored
 * "Tom &amp; Jerry" on the first save and doubled the escaping on every edit after it. */
const LOOKS_LIKE_HTML = /<[a-z][\s\S]*>/i;

/** Clean author-supplied rich text on its way to the database. */
export function sanitizeRichText(
	html: string,
	options?: { allowImages?: boolean },
): string {
	if (!LOOKS_LIKE_HTML.test(html)) return html;
	const allowImages = options?.allowImages !== false;
	/* @info - Only http, https, mailto and relative URLs survive; `data:`, `javascript:`,
	 * `vbscript:` and protocol-relative URLs are dropped from every URL attribute. */
	return sanitize(html, {
		allowedTags: allowImages
			? ALLOWED_TAGS
			: ALLOWED_TAGS.filter((tag) => tag !== "img"),
		allowedAttributes: ALLOWED_ATTRIBUTES,
		allowedClasses: ALLOWED_CLASSES,
		allowedSchemes: ["http", "https", "mailto"],
		allowProtocolRelative: false,
	});
}

/** @info - A post that cleans down to nothing is not a post, but an image-only body is. */
export function hasVisibleContent(html: string): boolean {
	if (/<img\b/i.test(html)) return true;
	return html.replace(/<[^>]*>/g, "").trim().length > 0;
}
