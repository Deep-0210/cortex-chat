export default function manifest() {
  return {
    name: "Cortex — AI Chat",
    short_name: "Cortex",
    description: "Your everyday AI assistant for questions, ideas, writing, and code, powered by Google Gemini.",
    start_url: "/",
    display: "standalone",
    background_color: "#111111",
    theme_color: "#111111",
    icons: [
      {
        src: "/icon.svg",
        sizes: "any",
        type: "image/svg+xml"
      },
      {
        src: "/icon1.png",
        sizes: "512x512",
        type: "image/png"
      }
    ]
  };
}
