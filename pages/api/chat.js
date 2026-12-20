import { handleStoredChat } from "../../web-conversations";

export const config = {
  api: { bodyParser: false, responseLimit: false },
  maxDuration: 300
};

export default async function handler(req, res) {
  await handleStoredChat(req, res);
}
