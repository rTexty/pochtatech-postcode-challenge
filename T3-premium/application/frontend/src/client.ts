import { createApi, browserTransport } from './api.js';

/** Single client instance per browser tab. Session cookies are HttpOnly and same-origin. */
export const api = createApi({ transport: browserTransport() });

export type { ApiError } from './api.js';
