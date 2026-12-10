import { describe, expect, it } from "vitest";
import { StorageService } from "@/services/storage.service";

/* @info - AC7: the presigned PUT signs content-type and content-length and no other header, so the
 * bucket's CORS rule (x-amz-* and Content-Type only) lets the browser preflight pass. */
describe("storage presign for form files", () => {
	const s = StorageService.getInstance();

	it("signs only content-type and content-length on the PUT", async () => {
		const { url } = await s.generatePresignedUploadUrl({
			key: "dev/form-files/1/abc.pdf",
			contentType: "application/pdf",
			contentLength: 1234,
			signContentType: true,
			expiresIn: 300,
		});
		const q = new URL(url).searchParams;
		const signed = (q.get("X-Amz-SignedHeaders") ?? "").split(";");
		expect(signed).toContain("content-type");
		expect(signed).toContain("content-length");
		const extra = signed.filter(
			(h) =>
				!["host", "content-type", "content-length"].includes(h) &&
				!h.startsWith("x-amz-"),
		);
		expect(extra).toEqual([]);
		expect(q.get("X-Amz-Expires")).toBe("300");
	});

	it("sets the response type and disposition on the signed GET", async () => {
		const url = await s.generatePresignedDownloadUrl({
			key: "dev/form-files/1/abc.pdf",
			expiresIn: 300,
			responseContentDisposition: `attachment; filename="a.pdf"`,
			responseContentType: "application/pdf",
		});
		const q = new URL(url).searchParams;
		expect(q.get("response-content-type")).toBe("application/pdf");
		expect(q.get("response-content-disposition")).toContain("attachment");
	});
});
