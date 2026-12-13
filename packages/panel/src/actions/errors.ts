import { ActionError } from "../contracts/errors.js";

export { ActionError };

export const notFound = (what: string, id: string): ActionError =>
  new ActionError("not_found", `${what} ${id} was not found`);
