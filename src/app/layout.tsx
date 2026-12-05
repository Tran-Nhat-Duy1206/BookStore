import type { Metadata } from "next";
import "@fontsource/lora/latin-400.css";
import "@fontsource/lora/vietnamese-400.css";
import "@fontsource/lora/latin-500.css";
import "@fontsource/lora/vietnamese-500.css";
import "@fontsource/be-vietnam-pro/latin-400.css";
import "@fontsource/be-vietnam-pro/vietnamese-400.css";
import "@fontsource/be-vietnam-pro/latin-500.css";
import "@fontsource/be-vietnam-pro/vietnamese-500.css";
import "./globals.css";
import { Header, Footer } from "@/components/shell";
import { DemoProvider } from "@/components/demo-state";
import { MotionProvider } from "@/components/motion";
import { site } from "@/config/site";
import { readCatalog } from "@/modules/catalog/read-catalog";
import { RealCatalogShell } from "@/components/real-catalog";
import { resolveStorefrontMode } from "@/modules/catalog-publication/real-source";

// Source selection is runtime-explicit. Never serve fixture-prerendered HTML
// after a local server is restarted in database mode (including DB failures).
export const dynamic = "force-dynamic";

const demoMetadata: Metadata = {
  title: {
    default: `${site.name} — Một góc nhỏ, ngàn câu chuyện`,
    template: `%s | ${site.name}`,
  },
  description: `${site.name} là không gian sách minh họa: khám phá sách hư cấu, bộ truyện và chuyện sau những trang sách. Chưa mở bán.`,
  robots: { index: false, follow: false },
};
export function generateMetadata(): Metadata {
  return resolveStorefrontMode() === "legacy"
    ? demoMetadata
    : {
        title: { default: site.name, template: `%s | ${site.name}` },
        description: `Danh mục sách của ${site.name}.`,
        robots: { index: false, follow: false },
      };
}

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  if (resolveStorefrontMode() !== "legacy") {
    return (
      <html lang={site.locale}>
        <body>
          <RealCatalogShell>{children}</RealCatalogShell>
        </body>
      </html>
    );
  }
  const { books } = await readCatalog();
  return (
    <html lang={site.locale}>
      <body>
        <a className="skip-link" href="#main-content">
          Bỏ qua đến nội dung
        </a>
        <MotionProvider>
          <DemoProvider books={books}>
            <Header />
            <main id="main-content" tabIndex={-1}>
              {children}
            </main>
            <Footer />
          </DemoProvider>
        </MotionProvider>
      </body>
    </html>
  );
}
