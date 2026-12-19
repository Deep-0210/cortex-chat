import { handleHealthRequest } from "../../web-chat";

export default function handler(req, res) {
  handleHealthRequest(req, res);
}
