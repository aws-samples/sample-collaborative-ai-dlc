import { GATEWAY_GRANT_MAX_TTL_SECONDS } from './gateway-grant.js';

export const GATEWAY_GRANT_RETIREMENT_MARGIN_SECONDS = 60 * 60;
export const GATEWAY_GRANT_RETIREMENT_SKEW_MS = 1000;
export const gatewayGrantRetirementExpiry = (nowMs) =>
  Math.floor(nowMs / 1000) +
  GATEWAY_GRANT_MAX_TTL_SECONDS +
  GATEWAY_GRANT_RETIREMENT_MARGIN_SECONDS;
export const executionRetirementSecond = (nowMs) =>
  Math.floor((nowMs + GATEWAY_GRANT_RETIREMENT_SKEW_MS) / 1000);
