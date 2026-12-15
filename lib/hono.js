const capture = require('./capture');
const scope = require('./scope');
const { sdkConsole } = require('./breadcrumbs');
const {
    normalizeRequestDataOptions,
    extractRawPathname,
    applyRequestToEvent,
    cacheClientIp,
    getClientIp,
    getErrorStatusCode,
    releaseRequestWhenOver,
} = require('./express');

const configuredApps = new WeakSet();
const wrappedErrorHandlers = new WeakSet();
const matchResultSymbolCache = new WeakMap();

function defaultShouldHandleError(error) {
    const status = getErrorStatusCode(error);
    return status === undefined || status < 300 || status >= 500;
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

function getHonoRoutePath(c) {
    const honoReq = c && c.req;
    if (!honoReq || typeof honoReq !== 'object') {
        return undefined;
    }
    try {
        if (typeof honoReq.routePath === 'string' && honoReq.routePath) {
            return honoReq.routePath;
        }
    } catch (_) {
        // ignore
    }
    try {
        const sym = getMatchResultSymbol(honoReq);
        if (sym) {
            const matchResult = honoReq[sym];
            const list = matchResult && matchResult[0];
            if (Array.isArray(list) && list.length > 0) {
                const idx = typeof honoReq.routeIndex === 'number' ? honoReq.routeIndex : list.length - 1;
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
        connection: incoming && incoming.connection,
    };
}

function getHonoTransactionName(state, adaptedReq) {
    if (!state || typeof state !== 'object') {
        return undefined;
    }
    const method = typeof adaptedReq.method === 'string' && adaptedReq.method
        ? adaptedReq.method.toUpperCase()
        : '';
    const route = state.c ? getHonoRoutePath(state.c) : undefined;
    const pathPart = route || extractRawPathname(adaptedReq);
    return method ? `${method} ${pathPart}` : pathPart;
}

function getHonoClientIp(state) {
    const incoming = state && state.env && state.env.incoming;
    return incoming ? getClientIp(incoming) : undefined;
}

function makeRequestContext(state, requestData) {
    return {
        req: state,
        app: null,
        requestData,
        _hono: true,
        adapt: adaptHonoRequest,
        getTransaction: getHonoTransactionName,
        getClientIp: getHonoClientIp,
        apply: applyRequestToEvent,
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

function honoErrorHandler(client, app, options = {}) {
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
        configuredApps.add(app);

        const opts = options && typeof options === 'object' ? options : {};
        const requestData = normalizeRequestDataOptions(opts.requestData, client._sendDefaultPii);
        const shouldHandleError = typeof opts.shouldHandleError === 'function'
            ? opts.shouldHandleError
            : defaultShouldHandleError;
        const scopeBreadcrumbOpts = client._scopeBreadcrumbOpts || null;

        if (typeof app.fetch === 'function') {
            const origFetch = app.fetch.bind(app);
            app.fetch = function monitorioHonoFetch(request, env, executionCtx) {
                const incoming = env && env.incoming;
                const outgoing = env && env.outgoing;
                try {
                    if (incoming) {
                        cacheClientIp(incoming);
                    }
                } catch (_) {
                    // never disrupt request handling
                }

                const state = { request, env, c: null };
                const requestContext = makeRequestContext(state, requestData);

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
                    return releaseWhenSettled(requestContext, outgoing, origFetch(request, env, executionCtx));
                }

                return scope.runWithScope((forked) => {
                    forked._requestContext = requestContext;
                    releaseRequestWhenOver(requestContext, outgoing);
                    return releaseWhenSettled(requestContext, outgoing, origFetch(request, env, executionCtx));
                }, scopeBreadcrumbOpts);
            };
        }

        if (typeof app.use === 'function') {
            app.use('*', function monitorioHonoRequestContext(c, next) {
                try {
                    const active = scope.getActiveScope();
                    if (active && active._requestContext && active._requestContext._hono && active._requestContext.req) {
                        active._requestContext.req.c = c;
                    }
                } catch (_) {
                    // never disrupt request handling
                }
                return next();
            });
        }

        function captureHonoError(err, c) {
            try {
                if (err !== undefined && err !== null && !capture.wasSent(err)) {
                    let captureIt = false;
                    try {
                        captureIt = Boolean(shouldHandleError(err));
                    } catch (hookErr) {
                        sdkConsole.warn('Monitorio shouldHandleError threw an error:', hookErr);
                        captureIt = defaultShouldHandleError(err);
                    }
                    if (captureIt) {
                        const state = c ? { request: c.req && c.req.raw, env: c.env, c } : null;
                        capture.captureException(client, err, {
                            level: 'error',
                            mechanism: 'auto.http.hono.context_error',
                            handled: false,
                            _requestContext: state ? makeRequestContext(state, requestData) : undefined,
                        });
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
            const wrapped = function monitorioHonoErrorHandler(err, c) {
                captureHonoError(err, c);
                return handler(err, c);
            };
            wrappedErrorHandlers.add(wrapped);
            return wrapped;
        }

        if (typeof app.errorHandler === 'function') {
            app.errorHandler = wrapErrorHandler(app.errorHandler);
        }

        const origOnError = app.onError;
        app.onError = function monitorioHonoOnError(handler) {
            return origOnError.call(this, wrapErrorHandler(handler));
        };
    } catch (err) {
        sdkConsole.warn('Monitorio honoErrorHandler failed:', err);
    }
}

module.exports = {
    defaultShouldHandleError,
    honoErrorHandler,
};
