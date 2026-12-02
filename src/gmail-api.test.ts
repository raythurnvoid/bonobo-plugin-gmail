import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { gmail_ApiError, gmail_backend, gmail_page_post } from "./gmail-api";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("gmail_page_post", () => {
	test("sends each host's token only to that host's backend", async () => {
		const fetchMock = vi.fn(async () => Response.json({ ok: true }));
		vi.stubGlobal("fetch", fetchMock);
		const client = { getToken: async () => "plu_test", refreshToken: async () => "plu_new" };

		await gmail_page_post({ ...client, apiOrigin: "https://dev-site.bonobo-senate.com" }, "/page/status", {}, z.object({ ok: z.boolean() }));
		expect(fetchMock.mock.calls.map((call) => String((call as unknown[])[0]))).toEqual([
			"https://dev-gmail-site.bonobo-senate.com/page/status",
		]);

		await expect(
			gmail_page_post({ ...client, apiOrigin: "https://other-host.example" }, "/page/status", {}, z.object({ ok: z.boolean() })),
		).rejects.toEqual(new gmail_ApiError("unknown_host"));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(gmail_backend("https://grand-finch-267.convex.site")).toBe("https://kindhearted-mallard-511.convex.site");
	});
});
