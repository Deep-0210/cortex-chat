import { getSiteUrl } from "../site-url";

export const metadata = {
  alternates: {
    canonical: "/"
  }
};

export default function Home() {
  const siteUrl = getSiteUrl();
  const structuredData = {
    "@context": "https://schema.org",
    "@type": "WebApplication",
    name: "Cortex — Free AI Chat & Terminal CLI",
    url: `${siteUrl}/`,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Web",
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD"
    },
    description: "Free AI chat and zero-dependency terminal coding assistant powered by Google Gemini."
  };

  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
    />
  );
}
