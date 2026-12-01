/**
 * T3 «Почта Премиум» — E5 API client.
 *
 * Framework-free on purpose: the same module runs in the browser bundle and in
 * Node integration tests. It only knows the binding contract in
 * `campaign/API_CONTRACT.md`:
 *   - success envelope  { data }
 *   - error envelope    { error: { code, message, details } }
 *   - money is integer kopecks (`*Kop`), never floats
 *   - every write sends `Idempotency-Key` + CSRF token
 *   - the server is authoritative for prices, eligibility and permissions
 *
 * The client never computes a price, never fabricates a payment result and never
 * silently turns a failed write into a success. Callers render what the server
 * returned, including its errors.
 */

export class ApiError extends Error {
  constructor(status, code, message, details = {}) {
    super(message || 'Запрос не выполнен');
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryable = status === 0 || status === 429 || status >= 500;
  }
}

export class NetworkError extends ApiError {
  constructor(message, cause) {
    super(0, 'NETWORK', message || 'Сервер недоступен. Проверьте соединение и повторите.', { cause: String(cause ?? '') });
  }
}

let idemCounter = 0;
export function idempotencyKey(scope = 'e5') {
  idemCounter += 1;
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${scope.slice(0, 20)}-${random}-${idemCounter}`;
}

/** Browser transport: same-origin cookies, no cross-origin writes. */
export function browserTransport(fetchImpl = globalThis.fetch) {
  return async function transport(method, url, { body, headers }) {
    const response = await fetchImpl(url, {
      method,
      headers,
      body,
      credentials: 'same-origin',
      mode: 'cors',
      cache: 'no-store'
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: Object.fromEntries([...response.headers.entries()]),
      text
    };
  };
}

/**
 * @param {object} options
 * @param {string} [options.base]  base URL ('' for same-origin)
 * @param {(method: string, url: string, init: object) => Promise<{status:number,headers:object,text:string}>} options.transport
 */
export function createApi({ base = '', transport } = {}) {
  if (typeof transport !== 'function') throw new TypeError('createApi requires a transport');
  let csrfToken = null;
  let clockAt = null;
  const listeners = new Set();

  function emit(event, payload) {
    for (const listener of listeners) {
      try {
        listener(event, payload);
      } catch {
        /* a broken listener must not corrupt the request path */
      }
    }
  }

  function rememberSession(session) {
    if (!session) return session;
    if (session.csrfToken) csrfToken = session.csrfToken;
    if (session.clockAt) clockAt = session.clockAt;
    emit('session', session);
    return session;
  }

  async function raw(method, path, { body, headers = {}, responseType } = {}) {
    const finalHeaders = { accept: 'application/json', ...headers };
    let payload;
    if (body !== undefined) {
      finalHeaders['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let response;
    try {
      response = await transport(method, `${base}${path}`, { body: payload, headers: finalHeaders });
    } catch (error) {
      throw new NetworkError('Сервер недоступен. Повторите попытку.', error);
    }
    if (responseType === 'text' && response.status >= 200 && response.status < 300) {
      return { status: response.status, text: response.text };
    }
    let parsed = null;
    if (response.text) {
      try {
        parsed = JSON.parse(response.text);
      } catch {
        parsed = { raw: response.text.slice(0, 400) };
      }
    }
    return { status: response.status, headers: response.headers, body: parsed };
  }

  function unwrap(response, path = '') {
    const { status, body } = response;
    if (status >= 200 && status < 300) {
      if (body && typeof body === 'object' && 'data' in body) return body.data;
      return body;
    }
    const error = body?.error;
    throw new ApiError(
      status,
      error?.code ?? (status === 0 ? 'NETWORK' : 'INTERNAL'),
      error?.message ?? `Запрос не выполнен (${status}) ${path}`.trim(),
      error?.details ?? {}
    );
  }

  function writeHeaders(idem) {
    const headers = { 'idempotency-key': idem };
    if (csrfToken) headers['x-csrf-token'] = csrfToken;
    return headers;
  }

  async function settle(method, path, options, { attempts, sleep }) {
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return unwrap(await raw(method, path, options), path);
      } catch (error) {
        lastError = error;
        const safeToRepeat = method === 'GET' || Boolean(options?.idem);
        const transient = error instanceof NetworkError || (error instanceof ApiError && error.status >= 500);
        if (!transient || !safeToRepeat || attempt === attempts) break;
        await sleep(120 * attempt);
      }
    }
    throw lastError;
  }

  const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  return {
    get csrfToken() {
      return csrfToken;
    },
    get clockAt() {
      return clockAt;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /**
     * GET with an optional retry. Reads are safe, so a transient network failure
     * is retried twice before the error surfaces to the UI.
     */
    async get(path, { attempts = 2, sleep = sleepDefault } = {}) {
      return settle('GET', path, {}, { attempts, sleep });
    },

    /**
     * POST that always carries an Idempotency-Key and the CSRF token. `idem`
     * must be stable across manual retries of the same user action so the server
     * replays the receipt instead of duplicating money or entitlements.
     */
    async post(path, body = {}, { idem, attempts = 2, sleep = sleepDefault } = {}) {
      if (!idem) throw new TypeError(`POST ${path} requires an explicit Idempotency-Key`);
      try {
        return await settle('POST', path, { body, idem, headers: writeHeaders(idem) }, { attempts, sleep });
      } catch (error) {
        // A rotated session (other tab logged in/out) invalidates the CSRF token.
        // Re-read the session once, then replay with the same idempotency key.
        const csrfFailure = error instanceof ApiError && error.status === 403 && /CSRF/i.test(error.message ?? '');
        if (!csrfFailure) throw error;
        await this.session();
        return settle('POST', path, { body, idem, headers: writeHeaders(idem) }, { attempts: 1, sleep });
      }
    },

    /** Raw text fetch (CSV export). Errors still surface as ApiError. */
    async text(path, accept = 'text/csv') {
      const response = await raw('GET', path, { headers: { accept }, responseType: 'text' });
      if (response.status >= 200 && response.status < 300) return response.text;
      throw new ApiError(response.status, response.body?.error?.code ?? 'INTERNAL', response.body?.error?.message ?? 'Экспорт недоступен', response.body?.error?.details ?? {});
    },

    /** GET /api/session — the only source of identity, role and CSRF token. */
    async session({ attempts = 2, sleep = sleepDefault } = {}) {
      return rememberSession(await settle('GET', '/api/session', {}, { attempts, sleep }));
    },

    async login(fixtureKey, { idem = idempotencyKey('login') } = {}) {
      return rememberSession(await this.post('/api/login', { fixtureKey }, { idem, attempts: 1 }));
    },

    async logout({ idem = idempotencyKey('logout') } = {}) {
      const data = await this.post('/api/logout', {}, { idem, attempts: 1 });
      emit('logout', data);
      return data;
    }
  };
}

export function isDenied(error) {
  return error instanceof ApiError && (error.status === 401 || error.status === 403 || error.code === 'FORBIDDEN' || error.code === 'UNAUTHENTICATED');
}

export function isUnavailable(error) {
  return error instanceof ApiError && (error.status === 404 || error.code === 'NOT_FOUND');
}
