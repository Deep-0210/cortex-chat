import "./globals.css";
import { Analytics } from "@vercel/analytics/next";
import { getSiteUrl } from "./site-url.js";

const shareImage = {
  url: "/icon1.png",
  width: 512,
  height: 512,
  type: "image/png",
  alt: "Cortex logo"
};

export const metadata = {
  metadataBase: new URL(getSiteUrl()),
  title: "Cortex — Free AI Chat & Terminal CLI",
  description: "Free AI chat and zero-dependency terminal coding assistant for questions, ideas, writing, and code, powered by Google Gemini.",
  applicationName: "Cortex",
  keywords: [
    "Cortex",
    "Cortex CLI",
    "free AI chat",
    "free chat CLI",
    "free Gemini chat",
    "free AI coding assistant",
    "Google Gemini",
    "terminal AI"
  ],
  robots: {
    index: true,
    follow: true
  },
  manifest: "/manifest.webmanifest",
  openGraph: {
    title: "Cortex — Free AI Chat & Terminal CLI",
    description: "Free AI chat and terminal CLI to explore ideas, write, learn, and work with code using Google Gemini.",
    type: "website",
    siteName: "Cortex",
    url: "/",
    images: [shareImage]
  },
  twitter: {
    card: "summary",
    title: "Cortex — Free AI Chat & Terminal CLI",
    description: "Free AI chat and terminal coding assistant, powered by Google Gemini.",
    images: [shareImage]
  }
};

export const viewport = {
  width: "device-width",
  initialScale: 1,
  colorScheme: "dark light",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#111111" }
  ]
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <body>
        {children}
        <Analytics />
      </body>
    </html>
  );
}
