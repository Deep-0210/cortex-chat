import "./globals.css";

export const metadata = {
  title: "Cortex — AI Chat",
  description: "Your everyday AI assistant for questions, ideas, writing, and code, powered by Google Gemini.",
  applicationName: "Cortex",
  openGraph: {
    title: "Cortex — AI Chat",
    description: "Explore ideas, write, learn, and work with code using Google Gemini.",
    type: "website",
    siteName: "Cortex"
  },
  twitter: {
    card: "summary",
    title: "Cortex — AI Chat",
    description: "Your everyday AI assistant, powered by Google Gemini."
  }
};

export const viewport = {
  width: "device-width",
  initialScale: 1,
  colorScheme: "dark light"
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <body>{children}</body>
    </html>
  );
}
