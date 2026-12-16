const capture = require('./capture');
const scope = require('./scope');
const { sdkConsole } = require('./breadcrumbs');
const {
    FILTERED_LARGE_BODY,
    MAX_BODY_PARSE_BYTES,
    normalizeRequestDataOptions,
    extractRawPathname,
    extractBody,
    applyRequestToEvent,
    cacheClientIp,
    getClientIp,
    releaseRequestWhenOver,
} = require('./express');

let net = null;
try {
    net = require('net');
} catch (_) {
    net = null;
}

const configuredApps = new WeakSet();
const wrappedErrorHandlers = new WeakSet();
const matchResultSymbolCache = new WeakMap();
const seenErrorsByContext = new WeakMap();
const BODY_READ_TIMEOUT_MS = 200;

function unwrapHonoError(err) {
    if (
        err instanceof Error
        && Object.getPrototypeOf(err) === Error.prototype
        && !Object.prototype.hasOwnProperty.call(err, 'message')
        && !err.message
        && Object.prototype.hasOwnProperty.call(err, 'cause')
        && !(err.cause instanceof Error)
    ) {
        return err.cause;
    }
    return err;
}

function getHonoErrorStatus(error) {
    if (!error || typeof error !== 'object') {
        return undefined;
    }
    try {
        const status = error.status;
        return typeof status === 'number' && Number.isFinite(status) ? status : undefined;
    } catch (_) {
        return undefined;
    }
}

function defaultShouldHandleError(error) {
    const status = getHonoErrorStatus(error);
    return status === undefined || status < 300 || status >= 500;
}

function markContextErrorSeen(c, err) {
    if (!c || typeof c !== 'object') {
        return false;
    }
    let seen = seenErrorsByContext.get(c);
    if (!seen) {
        seen = new Set();
        seenErrorsByContext.set(c, seen);
    }
    if (seen.has(err)) {
        return true;
    }
    seen.add(err);
    return false;
}

function getMatchResultSymbol(honoReq) {
    const proto = Object.getPrototypeOf(honoReq);
    if (!proto || typeof proto !== 'object') {
        return null;
    }
    if (matchResultSymbolCache.has(proto)) {
        return matchResultSymbolCache.get(proto);
    }
    let found = null;
    try {
        const symbols = Object.getOwnPropertySymbols(proto);
        for (let i = 0; i < symbols.length; i += 1) {
            const sym = symbols[i];
            const val = honoReq[sym];
            if (Array.isArray(val) && Array.isArray(val[0])) {
                found = sym;
                break;
            }
        }
    } catch (_) {
        found = null;
    }
    matchResultSymbolCache.set(proto, found);
    return found;
}

function getHonoRoutePath(c, explicitRouteIndex) {
    const honoReq = c && c.req;
    if (!honoReq || typeof honoReq !== 'object') {
        return undefined;
    }
    if (typeof explicitRouteIndex !== 'number') {
        try {
            if (typeof honoReq.routePath === 'string' && honoReq.routePath) {
                return honoReq.routePath;
            }
        } catch (_) {
            // ignore
        }
    }
    try {
        const sym = getMatchResultSymbol(honoReq);
        if (sym) {
            const matchResult = honoReq[sym];
            const list = matchResult && matchResult[0];
            if (Array.isArray(list) && list.length > 0) {
                const idx = typeof explicitRouteIndex === 'number'
                    ? explicitRouteIndex
                    : (typeof honoReq.routeIndex === 'number' ? honoReq.routeIndex : list.length - 1);
                const entry = idx >= 0 && idx < list.length ? list[idx] : list[list.length - 1];
                const route = entry && entry[0] && entry[0][1];
                if (route && typeof route.path === 'string' && route.path) {
                    return route.path;
                }
            }
        }
    } catch (_) {
        // ignore
    }
    try {
        if (typeof honoReq.routePath === 'string' && honoReq.routePath) {
            return honoReq.routePath;
        }
    } catch (_) {
        // ignore
    }
    return undefined;
}

function headersFromWebHeaders(webHeaders) {
    if (!webHeaders || typeof webHeaders.forEach !== 'function') {
        return undefined;
    }
    const out = {};
    let count = 0;
    webHeaders.forEach((value, key) => {
        out[key.toLowerCase()] = value;
        count += 1;
    });
    return count > 0 ? out : undefined;
}

function headerValue(headers, webHeaders, name) {
    if (headers && typeof headers === 'object') {
        const val = headers[name];
        if (typeof val === 'string') {
            return val;
        }
        if (Array.isArray(val) && val.length > 0 && typeof val[0] === 'string') {
            return val[0];
        }
    }
    if (webHeaders && typeof webHeaders.get === 'function') {
        try {
            const val = webHeaders.get(name);
            if (typeof val === 'string') {
                return val;
            }
        } catch (_) {
            // ignore
        }
    }
    return undefined;
}

function adaptHonoRequest(state) {
    if (!state || typeof state !== 'object') {
        return null;
    }
    const { request, env, c } = state;
    const incoming = env && env.incoming;
    const webReq = request || (c && c.req && c.req.raw);
    const method = (c && c.req && c.req.method)
        || (webReq && webReq.method)
        || (incoming && incoming.method);
    const url = (incoming && typeof incoming.url === 'string' && incoming.url)
        || (c && c.req && typeof c.req.url === 'string' && c.req.url)
        || (webReq && typeof webReq.url === 'string' && webReq.url)
        || '/';
    const headers = (incoming && incoming.headers && typeof incoming.headers === 'object')
        ? incoming.headers
        : headersFromWebHeaders(webReq && webReq.headers);
    const body = incoming && incoming.body !== undefined ? incoming.body : undefined;
    return {
        method,
        url,
        originalUrl: url,
        headers,
        body,
        socket: incoming && incoming.socket,
    };
}

function rawSocketCarrier(incoming) {
    if (!incoming || typeof incoming !== 'object') {
        return undefined;
    }
    try {
        return { socket: incoming.socket };
    } catch (_) {
        return undefined;
    }
}

function normalizeCandidateIp(raw) {
    if (typeof raw !== 'string') {
        return undefined;
    }
    let candidate = raw.trim();
    if (!candidate || candidate.length > 64) {
        return undefined;
    }
    if (candidate[0] === '[') {
        const closeIdx = candidate.indexOf(']');
        if (closeIdx === -1) {
            return undefined;
        }
        candidate = candidate.slice(1, closeIdx);
    } else if (candidate.includes(':') && !candidate.includes('::')) {
        const firstColon = candidate.indexOf(':');
        if (firstColon === candidate.lastIndexOf(':')) {
            candidate = candidate.slice(0, firstColon);
        }
    }
    if (net && typeof net.isIP === 'function') {
        return net.isIP(candidate) ? candidate : undefined;
    }
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(candidate)) {
        return candidate.split('.').every((part) => Number(part) <= 255) ? candidate : undefined;
    }
    if (/^[0-9a-fA-F:]+$/.test(candidate) && candidate.includes(':')) {
        return candidate;
    }
    return undefined;
}

function getHonoTransactionName(state, adaptedReq) {
    if (!state || typeof state !== 'object') {
        return undefined;
    }
    const method = typeof adaptedReq.method === 'string' && adaptedReq.method
        ? adaptedReq.method.toUpperCase()
        : '';
    const route = state.c ? getHonoRoutePath(state.c, state.routeIndex) : undefined;
    const pathPart = route || extractRawPathname(adaptedReq);
    return method ? `${method} ${pathPart}` : pathPart;
}

function getHonoClientIp(state) {
    if (!state || typeof state !== 'object') {
        return undefined;
    }
    const incoming = state.env && state.env.incoming;
    const headers = incoming && incoming.headers && typeof incoming.headers === 'object' ? incoming.headers : null;
    const webReq = state.request || (state.c && state.c.req && state.c.req.raw);
    const webHeaders = webReq && webReq.headers;

    const xff = headerValue(headers, webHeaders, 'x-forwarded-for');
    if (xff) {
        const valid = normalizeCandidateIp(xff.split(',')[0]);
        if (valid) {
            return valid;
        }
    }
    const xRealIp = headerValue(headers, webHeaders, 'x-real-ip');
    if (xRealIp) {
        const valid = normalizeCandidateIp(xRealIp);
        if (valid) {
            return valid;
        }
    }
    return incoming ? getClientIp(incoming, rawSocketCarrier(incoming)) : undefined;
}

function formDataToPlainObject(fd) {
    if (!fd || typeof fd.forEach !== 'function') {
        return undefined;
    }
    const out = {};
    let count = 0;
    fd.forEach((value, key) => {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
            return;
        }
        const entry = typeof value === 'string'
            ? value
            : (value && typeof value.name === 'string' ? `[File: ${value.name}]` : '[Blob]');
        if (Object.prototype.hasOwnProperty.call(out, key)) {
            if (Array.isArray(out[key])) {
                out[key].push(entry);
            } else {
                out[key] = [out[key], entry];
            }
        } else {
            out[key] = entry;
        }
        count += 1;
    });
    return count > 0 ? out : undefined;
}

function boundPromise(promise, timeoutMs) {
    return new Promise((resolve) => {
        let done = resolve;
        let timer = null;
        const finish = (val) => {
            if (!done) {
                return;
            }
            const cb = done;
            done = null;
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            cb(val);
        };
        timer = setTimeout(() => finish(undefined), timeoutMs);
        if (timer && typeof timer.unref === 'function') {
            timer.unref();
        }
        try {
            Promise.resolve(promise).then(finish, () => finish(undefined));
        } catch (_) {
            finish(undefined);
        }
    });
}

function readClonedBodyBounded(cloned, timeoutMs) {
    return new Promise((resolve) => {
        let done = resolve;
        let reader = null;
        let timer = null;
        const chunks = [];
        const finish = (val) => {
            if (!done) {
                return;
            }
            const cb = done;
            done = null;
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            chunks.length = 0;
            if (reader) {
                const activeReader = reader;
                reader = null;
                try {
                    activeReader.cancel().catch(() => {});
                } catch (_) {
                    // ignore
                }
            }
            cb(val);
        };
        timer = setTimeout(() => finish(undefined), timeoutMs);
        if (timer && typeof timer.unref === 'function') {
            timer.unref();
        }
        try {
            const stream = cloned.body;
            if (!stream || typeof stream.getReader !== 'function') {
                finish(undefined);
                return;
            }
            reader = stream.getReader();
            let total = 0;
            const pump = () => {
                reader.read().then((res) => {
                    if (!done) {
                        return;
                    }
                    if (!res || res.done) {
                        reader = null;
                        finish(total > 0 ? Buffer.concat(chunks, total) : undefined);
                        return;
                    }
                    if (res.value) {
                        const buf = Buffer.from(res.value.buffer, res.value.byteOffset, res.value.byteLength);
                        total += buf.length;
                        if (total > MAX_BODY_PARSE_BYTES) {
                            finish(FILTERED_LARGE_BODY);
                            return;
                        }
                        chunks.push(buf);
                    }
                    pump();
                }, () => finish(undefined));
            };
            pump();
        } catch (_) {
            finish(undefined);
        }
    });
}

function startHonoBodyRead(state, allowClone) {
    if (!state || typeof state !== 'object') {
        return null;
    }
    const { request, env, c } = state;
    const incoming = env && env.incoming;
    const webReq = request || (c && c.req && c.req.raw);
    const headers = incoming && incoming.headers && typeof incoming.headers === 'object' ? incoming.headers : null;
    const webHeaders = webReq && webReq.headers;
    const method = (c && c.req && c.req.method)
        || (webReq && webReq.method)
        || (incoming && incoming.method)
        || '';
    const contentType = headerValue(headers, webHeaders, 'content-type') || '';

    const bodyCache = c && c.req && c.req.bodyCache && typeof c.req.bodyCache === 'object'
        ? c.req.bodyCache
        : null;

    if (bodyCache) {
        if (bodyCache.text) {
            return {
                promise: boundPromise(bodyCache.text, BODY_READ_TIMEOUT_MS),
                method,
                contentType,
            };
        }
        if (bodyCache.arrayBuffer) {
            return {
                promise: boundPromise(
                    Promise.resolve(bodyCache.arrayBuffer).then((ab) => {
                        if (!ab || typeof ab.byteLength !== 'number' || ab.byteLength === 0) {
                            return undefined;
                        }
                        if (ab.byteLength > MAX_BODY_PARSE_BYTES) {
                            return FILTERED_LARGE_BODY;
                        }
                        return Buffer.from(ab);
                    }),
                    BODY_READ_TIMEOUT_MS,
                ),
                method,
                contentType,
            };
        }
        if (bodyCache.json) {
            return {
                promise: boundPromise(bodyCache.json, BODY_READ_TIMEOUT_MS),
                method,
                contentType,
            };
        }
        if (bodyCache.formData) {
            return {
                promise: boundPromise(
                    Promise.resolve(bodyCache.formData).then(formDataToPlainObject),
                    BODY_READ_TIMEOUT_MS,
                ),
                method,
                contentType,
            };
        }
        if (bodyCache.blob) {
            return {
                promise: boundPromise(
                    Promise.resolve(bodyCache.blob).then((blob) => {
                        if (!blob || !blob.size) {
                            return undefined;
                        }
                        if (blob.size > MAX_BODY_PARSE_BYTES) {
                            return FILTERED_LARGE_BODY;
                        }
                        return typeof blob.arrayBuffer === 'function'
                            ? blob.arrayBuffer().then((ab) => Buffer.from(ab))
                            : undefined;
                    }),
                    BODY_READ_TIMEOUT_MS,
                ),
                method,
                contentType,
            };
        }
    }

    if (!allowClone || !webReq || typeof webReq.clone !== 'function') {
        return null;
    }
    const upperMethod = String(method).toUpperCase();
    if (upperMethod === 'GET' || upperMethod === 'HEAD') {
        return null;
    }
    const rawContentLength = headerValue(headers, webHeaders, 'content-length');
    const transferEncoding = headerValue(headers, webHeaders, 'transfer-encoding');
    if (rawContentLength !== undefined) {
        const parsedLen = parseInt(rawContentLength, 10);
        if (Number.isFinite(parsedLen) && parsedLen > MAX_BODY_PARSE_BYTES) {
            return {
                promise: Promise.resolve(FILTERED_LARGE_BODY),
                method,
                contentType,
            };
        }
        if (parsedLen === 0 && !transferEncoding) {
            return null;
        }
    } else if (incoming && !(incoming.httpVersionMajor >= 2) && !transferEncoding) {
        return null;
    }

    try {
        if (webReq.bodyUsed || webReq.body === null) {
            return null;
        }
        const cloned = webReq.clone();
        return {
            promise: readClonedBodyBounded(cloned, BODY_READ_TIMEOUT_MS),
            method,
            contentType,
        };
    } catch (_) {
        return null;
    }
}

function applyHonoRequestToEvent(event, reqContext, options) {
    applyRequestToEvent(event, reqContext, options);
    if (
        !reqContext
        || !reqContext.requestData
        || !reqContext.requestData.body
        || (event.request && event.request.data !== undefined)
        || !options
        || typeof options.addPreparer !== 'function'
    ) {
        return;
    }
    const bodyTask = startHonoBodyRead(reqContext.req, Boolean(reqContext._allowBodyClone));
    if (!bodyTask) {
        return;
    }
    const { promise, method, contentType } = bodyTask;
    options.addPreparer(async (ev) => {
        if (ev.request && ev.request.data !== undefined) {
            return;
        }
        const rawBody = await promise;
        if (rawBody === undefined || rawBody === null) {
            return;
        }
        const data = rawBody === FILTERED_LARGE_BODY
            ? FILTERED_LARGE_BODY
            : extractBody({
                method,
                headers: contentType ? { 'content-type': contentType } : {},
                body: rawBody,
            });
        if (data !== undefined) {
            ev.request = Object.assign({}, ev.request, { data });
        }
    });
}

function makeRequestContext(state, requestData, allowBodyClone) {
    return {
        req: state,
        app: null,
        requestData,
        _hono: true,
        _allowBodyClone: Boolean(allowBodyClone),
        adapt: adaptHonoRequest,
        getTransaction: getHonoTransactionName,
        getClientIp: getHonoClientIp,
        apply: applyHonoRequestToEvent,
    };
}

function releaseWhenSettled(requestContext, outgoing, result) {
    if (outgoing && typeof outgoing.once === 'function') {
        return result;
    }
    const release = () => { requestContext.req = null; };
    if (result && typeof result.then === 'function') {
        result.then(release, release);
    } else {
        release();
    }
    return result;
}

function setupHonoErrorHandler(client, app, options = {}) {
    try {
        if (!app || typeof app.onError !== 'function') {
            return;
        }
        if (!client || !client._transport || !client._transport._credentials()) {
            return;
        }
        if (configuredApps.has(app)) {
            return;
        }

        const opts = options && typeof options === 'object' ? options : {};
        const requestData = normalizeRequestDataOptions(opts.requestData, client._sendDefaultPii);
        const shouldHandleError = typeof opts.shouldHandleError === 'function'
            ? opts.shouldHandleError
            : defaultShouldHandleError;
        const scopeBreadcrumbOpts = client._scopeBreadcrumbOpts || null;
        const wrappedByOriginal = new WeakMap();

        function captureHonoError(err, c, explicitRouteIndex) {
            try {
                if (err === undefined || err === null) {
                    return;
                }
                if (markContextErrorSeen(c, err)) {
                    return;
                }
                const unwrapped = unwrapHonoError(err);
                if (capture.wasSent(err) || (unwrapped !== err && capture.wasSent(unwrapped))) {
                    return;
                }
                let captureIt = false;
                try {
                    captureIt = Boolean(shouldHandleError(unwrapped, c));
                } catch (hookErr) {
                    sdkConsole.warn('Monitorio shouldHandleError threw an error:', hookErr);
                    captureIt = defaultShouldHandleError(unwrapped);
                }
                if (captureIt) {
                    const state = c
                        ? { request: c.req && c.req.raw, env: c.env, c, routeIndex: explicitRouteIndex }
                        : null;
                    capture.captureException(client, unwrapped, {
                        level: 'error',
                        mechanism: 'auto.http.hono.context_error',
                        handled: false,
                        _requestContext: state ? makeRequestContext(state, requestData, true) : undefined,
                    });
                    if (unwrapped !== err) {
                        capture.markSent(err);
                    }
                }
            } catch (internalErr) {
                sdkConsole.warn('Monitorio Hono error handler failed:', internalErr);
            }
        }

        function wrapErrorHandler(handler) {
            if (typeof handler !== 'function' || wrappedErrorHandlers.has(handler)) {
                return handler;
            }
            if (wrappedByOriginal.has(handler)) {
                return wrappedByOriginal.get(handler);
            }
            const wrapped = function monitorioHonoErrorHandler(err, c) {
                captureHonoError(err, c);
                return handler(err, c);
            };
            wrappedErrorHandlers.add(wrapped);
            wrappedByOriginal.set(handler, wrapped);
            return wrapped;
        }

        let inFlightFetches = 0;
        let savedErrorHandler = null;
        let activeWrappedErrorHandler = null;

        const finishFetch = () => {
            inFlightFetches -= 1;
            if (inFlightFetches <= 0) {
                inFlightFetches = 0;
                if (activeWrappedErrorHandler && app.errorHandler === activeWrappedErrorHandler) {
                    app.errorHandler = savedErrorHandler;
                }
                savedErrorHandler = null;
                activeWrappedErrorHandler = null;
            }
        };

        if (typeof app.fetch === 'function') {
            const origFetch = app.fetch.bind(app);
            app.fetch = function monitorioHonoFetch(request, env, executionCtx) {
                const incoming = env && env.incoming;
                const outgoing = env && env.outgoing;
                try {
                    if (incoming) {
                        cacheClientIp(incoming, rawSocketCarrier(incoming));
                    }
                } catch (_) {
                    // never disrupt request handling
                }

                const state = { request, env, c: null };
                const requestContext = makeRequestContext(state, requestData, false);

                const runFetch = () => {
                    if (
                        inFlightFetches === 0
                        && typeof app.errorHandler === 'function'
                        && !wrappedErrorHandlers.has(app.errorHandler)
                    ) {
                        savedErrorHandler = app.errorHandler;
                        activeWrappedErrorHandler = wrapErrorHandler(savedErrorHandler);
                        app.errorHandler = activeWrappedErrorHandler;
                    }
                    inFlightFetches += 1;
                    let result;
                    try {
                        result = origFetch(request, env, executionCtx);
                    } catch (syncErr) {
                        finishFetch();
                        throw syncErr;
                    }
                    if (result && typeof result.then === 'function') {
                        result.then(finishFetch, finishFetch);
                    } else {
                        finishFetch();
                    }
                    return releaseWhenSettled(requestContext, outgoing, result);
                };

                let requestScope = null;
                try {
                    requestScope = scope.getActiveRequestScope(incoming);
                } catch (_) {
                    requestScope = null;
                }
                if (requestScope && !requestScope._requestContext) {
                    requestScope._requestContext = requestContext;
                    if (scopeBreadcrumbOpts) {
                        requestScope._options = scopeBreadcrumbOpts;
                    }
                    releaseRequestWhenOver(requestContext, outgoing);
                    return runFetch();
                }

                return scope.runWithScope((forked) => {
                    forked._requestContext = requestContext;
                    releaseRequestWhenOver(requestContext, outgoing);
                    return runFetch();
                }, scopeBreadcrumbOpts);
            };
        }

        const origOnError = app.onError;
        app.onError = function monitorioHonoOnError(handler) {
            return origOnError.call(this, wrapErrorHandler(handler));
        };

        if (typeof app.use === 'function') {
            try {
                app.use('*', async function monitorioHonoRequestContext(c, next) {
                    let errorRouteIndex;
                    try {
                        const active = scope.getActiveScope();
                        if (active && active._requestContext && active._requestContext._hono && active._requestContext.req) {
                            active._requestContext.req.c = c;
                        }
                        if (c && typeof c === 'object') {
                            const desc = Object.getOwnPropertyDescriptor(c, 'error');
                            if (!desc || desc.configurable) {
                                let currentError = c.error;
                                Object.defineProperty(c, 'error', {
                                    configurable: true,
                                    enumerable: true,
                                    get() {
                                        return currentError;
                                    },
                                    set(val) {
                                        currentError = val;
                                        if (val !== undefined && val !== null && c.req && typeof c.req.routeIndex === 'number') {
                                            errorRouteIndex = c.req.routeIndex;
                                        }
                                    },
                                });
                            }
                        }
                    } catch (_) {
                        // never disrupt request handling
                    }
                    try {
                        await next();
                    } catch (err) {
                        captureHonoError(err, c, errorRouteIndex);
                        throw err;
                    }
                    if (c && c.error !== undefined && c.error !== null) {
                        captureHonoError(c.error, c, errorRouteIndex);
                    }
                });
            } catch (_) {
                // SmartRouter forbids adding routes after the matcher is built; fetch and onError still capture errors.
            }
        }

        configuredApps.add(app);
    } catch (err) {
        sdkConsole.warn('Monitorio setupHonoErrorHandler failed:', err);
    }
}

module.exports = {
    defaultShouldHandleError,
    setupHonoErrorHandler,
};
