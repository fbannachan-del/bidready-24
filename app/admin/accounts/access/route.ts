import { NextRequest, NextResponse } from "next/server";
import { isTrustedBrowserPost, publicAppUrl } from "@/lib/admin-auth";
import { accessContextFromRequest } from "@/lib/project-access";
import { setCustomerAccessTier, type CustomerAccessTier } from "@/lib/customer-auth";

export const runtime = "nodejs";

function redirectToAdmin(request: NextRequest, access: "updated" | "not_found") {
  const url = publicAppUrl("/admin", request.url, process.env.APP_URL);
  url.searchParams.set("access", access);
  const response = NextResponse.redirect(url, 303);
  response.headers.set("cache-control", "no-store");
  response.headers.set("referrer-policy", "no-referrer");
  return response;
}

export async function POST(request: NextRequest) {
  if (!accessContextFromRequest(request).isAdmin) {
    return new NextResponse("Admin access required", { status: 403 });
  }
  if (!isTrustedBrowserPost(request.url, request.headers, process.env.APP_URL)) {
    return new NextResponse("Invalid request origin", { status: 403 });
  }

  const form = await request.formData().catch(() => null);
  const accountId = typeof form?.get("account_id") === "string" ? String(form.get("account_id")) : "";
  const requestedTier = form?.get("access_tier");
  const accessTier: CustomerAccessTier | null = requestedTier === "standard" || requestedTier === "demo_full"
    ? requestedTier
    : null;
  if (!accessTier || !/^acct_[a-f0-9]{20}$/.test(accountId)) return redirectToAdmin(request, "not_found");

  const account = setCustomerAccessTier(accountId, accessTier);
  return redirectToAdmin(request, account ? "updated" : "not_found");
}
