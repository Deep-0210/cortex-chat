import { handleConversationRequest } from "../../../web-conversations";

export const config = { api: { bodyParser: false, responseLimit: false } };

export default async function handler(req, res) {
  await handleConversationRequest(req, res);
}
