import ChatWorkspace from "../components/chat-workspace";

const author = { name: "Deep Patel", url: "https://deeppatel-dev.vercel.app" };

export const metadata = {
  authors: [author],
  creator: author.name
};

export default function ChatLayout({ children }) {
  return (
    <>
      <ChatWorkspace author={author} />
      {children}
    </>
  );
}
