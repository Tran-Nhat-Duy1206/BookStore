import { NextResponse, type NextRequest } from "next/server";
import {
  readRealCatalog,
  resolveStorefrontMode,
} from "./modules/catalog-publication/real-source";

const noStore = { "Cache-Control": "private, no-store, max-age=0" };
const slug = /^\/products\/[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const staticAsset =
  /^\/_next\/static\/[A-Za-z0-9_@+.-]+(?:\/[A-Za-z0-9_@+.-]+)*$/u;

function unavailable() {
  return new NextResponse("Không tìm thấy trang", {
    status: 404,
    headers: { ...noStore, "Content-Type": "text/plain; charset=utf-8" },
  });
}

export async function proxy(request: NextRequest) {
  const mode = resolveStorefrontMode();
  if (mode === "legacy") return NextResponse.next();
  const path = request.nextUrl.pathname;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new NextResponse(null, {
      status: 405,
      headers: { ...noStore, Allow: "GET, HEAD" },
    });
  }
  if (
    staticAsset.test(path) &&
    !path.split("/").some((piece) => piece === "." || piece === "..")
  ) {
    return NextResponse.next();
  }
  if (path === "/") {
    const location = request.nextUrl.clone();
    location.pathname = "/catalog";
    location.search = "";
    return NextResponse.redirect(location, { status: 307, headers: noStore });
  }
  const query = request.nextUrl.searchParams;
  if (slug.test(path) && query.has("inquire")) {
    const id = query.get("inquire");
    if (
      mode !== "real" ||
      request.method !== "GET" ||
      query.size !== 1 ||
      !id ||
      !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(id) ||
      request.headers.get("sec-fetch-mode") !== "navigate" ||
      request.headers.get("sec-fetch-dest") !== "document" ||
      request.headers.has("rsc") ||
      request.headers.has("purpose") ||
      request.headers.has("sec-purpose") ||
      request.headers.has("next-router-prefetch")
    )
      return unavailable();
    const selected = await readRealCatalog();
    if (
      !selected.ok ||
      !selected.snapshot.products.some(
        (product) =>
          product.slug === path.slice("/products/".length) &&
          product.offers.some(
            (offer) => offer.id === id && offer.availability === "in_stock",
          ),
      )
    )
      return unavailable();
    return new NextResponse(null, {
      status: 303,
      headers: {
        ...noStore,
        Location: selected.contact.url,
        "Referrer-Policy": "no-referrer",
      },
    });
  }
  if (slug.test(path)) {
    // Reject unavailable detail requests before Next can flush an HTML or Flight
    // shell. The page performs its own fresh read; this is not a source grant.
    if (mode !== "real") return unavailable();
    const selected = await readRealCatalog();
    if (
      !selected.ok ||
      !selected.snapshot.products.some(
        (product) => product.slug === path.slice("/products/".length),
      )
    )
      return unavailable();
    return NextResponse.next({ headers: noStore });
  }
  if (path === "/catalog") return NextResponse.next({ headers: noStore });
  return unavailable();
}

export const config = { matcher: "/:path*" };
