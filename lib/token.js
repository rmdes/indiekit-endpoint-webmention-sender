import { createHash, timingSafeEqual } from "node:crypto";
import jwt from "jsonwebtoken";

const digest = (value) => createHash("sha256").update(value).digest();

/**
 * Verify a JSON Web Token
 * @param {string} token - Token
 * @param {string|undefined} secret - Secret it should be signed with
 * @param {object} [options] - Verification options
 * @returns {object|undefined} Payload, if the token is valid
 */
const verify = (token, secret, options) => {
  if (!secret) return;
  try {
    return jwt.verify(token, secret, { algorithms: ["HS256"], ...options });
  } catch {
    // Not a valid token
  }
};

/**
 * Check that a request may send webmentions. It needs one of:
 *
 * - a signature by Netlify, made with `WEBHOOK_SECRET`, as for `/syndicate`
 * - `WEBHOOK_SECRET` itself, for services that do not sign their webhooks
 * - an Indiekit access token with the `update` scope
 * @param {object} request - Express request
 * @returns {boolean} Request is allowed
 */
export const isAllowed = ({ headers, query, body }) => {
  const { SECRET, WEBHOOK_SECRET } = process.env;

  const signature = headers["x-webhook-signature"];
  if (signature) {
    return Boolean(verify(signature, WEBHOOK_SECRET, { issuer: "netlify" }));
  }

  const token =
    headers.authorization?.match(/^Bearer (.+)$/i)?.[1] ??
    query.token ??
    body?.token;
  if (!token || typeof token !== "string") return false;

  if (WEBHOOK_SECRET && timingSafeEqual(digest(token), digest(WEBHOOK_SECRET))) {
    return true;
  }

  return Boolean(verify(token, SECRET)?.scope?.includes("update"));
};
