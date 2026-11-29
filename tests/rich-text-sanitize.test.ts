import { describe, expect, it } from "vitest";
import {
	hasVisibleContent,
	sanitizeRichText,
} from "@/helpers/sanitize-html.helper";

/**
 * @info - The backend is a trust boundary: a request can be crafted without the frontend, so
 * every field that is later rendered as HTML has to be cleaned before it is stored. These
 * cases are the ones that defeated the frontend's hand-rolled walker, plus the formatting the
 * editors legitimately emit.
 */
describe("sanitizeRichText", () => {
	it("leaves plain text byte for byte", () => {
		for (const text of [
			"Tom & Jerry",
			"if a < b",
			"line one\nline two",
			"5 > 3 and 2 < 4",
			"   padded   ",
		]) {
			expect(sanitizeRichText(text)).toBe(text);
		}
	});

	it("keeps the formatting the editors emit", () => {
		const out = sanitizeRichText(
			'<h2>Title</h2><p><strong>b</strong> <em>i</em> <s>s</s> <code>x</code></p>' +
				"<ul><li>one</li></ul><blockquote><p>q</p></blockquote>" +
				'<a href="https://tryhive.app/x" target="_blank" rel="noopener">link</a>' +
				'<img src="/images/x.png" alt="cover">' +
				'<pre class="rounded-lg text-sm"><code class="language-js"><span class="hljs-keyword">const</span> a = 1;</code></pre>',
		);

		for (const fragment of [
			"<h2>",
			"<strong>",
			"<em>",
			"<s>",
			"<code>",
			"<ul>",
			"<blockquote>",
			'href="https://tryhive.app/x"',
			'rel="noopener"',
			"<img",
			'class="language-js"',
			'class="hljs-keyword"',
			'class="rounded-lg text-sm"',
		]) {
			expect(out).toContain(fragment);
		}
	});

	it("strips event handlers and script URLs", () => {
		for (const html of [
			"<img src=x onerror=alert(1)>",
			'<p onclick="alert(1)">x</p>',
			"<a href=javascript:alert(1)>x</a>",
			"<a href=java&#115;cript:alert(1)>x</a>",
			"<a href=vbscript:msgbox(1)>x</a>",
			"<a href=javascript&colon;alert(1)>x</a>",
		]) {
			const out = sanitizeRichText(html);
			expect(out).not.toMatch(/on\w+\s*=/i);
			expect(out).not.toMatch(/javascript:|vbscript:/i);
		}
	});

	it("cannot be bypassed with an HTML comment containing a quote", () => {
		for (const html of [
			'<!-- " --><img src=x onerror=alert(1)>',
			"<!-- ' --><img src=x onerror=alert(1)>",
			'<p>a</p><!-- " --><a href=javascript:alert(1)>x</a>',
		]) {
			const out = sanitizeRichText(html);
			expect(out).not.toMatch(/onerror/i);
			expect(out).not.toMatch(/javascript:/i);
		}
	});

	it("allows http, https, mailto and relative URLs only", () => {
		expect(sanitizeRichText('<a href="mailto:a@example.com">m</a>')).toContain(
			"mailto:",
		);
		expect(sanitizeRichText('<a href="/dashboard">d</a>')).toContain(
			'href="/dashboard"',
		);
		expect(sanitizeRichText('<a href="https://tryhive.app">h</a>')).toContain(
			"https://tryhive.app",
		);

		for (const html of [
			'<a href="data:text/html,<script>alert(1)</script>">x</a>',
			'<a href="//evil.example/x">x</a>',
			'<img src="data:image/svg+xml,<svg onload=alert(1)>" alt="x">',
		]) {
			expect(sanitizeRichText(html)).not.toMatch(/data:|\/\/evil\.example/);
		}
	});

	it("keeps only the classes the editor sets", () => {
		const out = sanitizeRichText(
			'<a href="/x" class="text-primary underline cursor-pointer fixed inset-0">x</a>' +
				'<pre class="rounded-lg text-sm fixed"><code class="language-js"><span class="hljs-keyword fixed">y</span></code></pre>',
		);
		for (const kept of [
			"text-primary",
			"underline",
			"cursor-pointer",
			"rounded-lg",
			"text-sm",
			"language-js",
			"hljs-keyword",
		]) {
			expect(out).toContain(kept);
		}
		expect(out).not.toMatch(/fixed|inset-0/);
	});

	it("drops frames, forms and other embeddable tags", () => {
		const out = sanitizeRichText(
			'<iframe src="https://evil.example"></iframe><form><input name="a"></form><p>kept</p>',
		);
		expect(out).not.toMatch(/iframe|form|input/i);
		expect(out).toContain("<p>kept</p>");
	});

	it("leaves an empty body empty", () => {
		expect(sanitizeRichText("")).toBe("");
	});
});

/** @info - A post that cleans down to nothing is not a post. An image-only body is. */
describe("hasVisibleContent", () => {
	it("rejects bodies with no text and no image", () => {
		expect(hasVisibleContent("")).toBe(false);
		expect(hasVisibleContent("   ")).toBe(false);
		expect(hasVisibleContent("<p></p>")).toBe(false);
		expect(hasVisibleContent("<p> </p>")).toBe(false);
	});

	it("accepts text or an image", () => {
		expect(hasVisibleContent("Tom & Jerry")).toBe(true);
		expect(hasVisibleContent("<p>hi</p>")).toBe(true);
		expect(hasVisibleContent('<img src="/x.png" alt="">')).toBe(true);
	});
});
