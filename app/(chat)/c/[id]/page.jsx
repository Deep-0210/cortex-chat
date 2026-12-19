import { notFound } from "next/navigation";

export const metadata = {
  robots: {
    index: false,
    follow: false
  }
};

export default async function ConversationPage({ params }) {
  const { id } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) notFound();
  return null;
}
