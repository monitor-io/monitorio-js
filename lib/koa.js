const capture = require('./capture');
const scope = require('./scope');
const { sdkConsole } = require('./breadcrumbs');
const {
    normalizeRequestDataOptions,
    extractRawPathname,
    joinRoutePath,
    applyRequestToEvent,
    cacheClientIp,
    getClientIp,
    releaseRequestWhenOver,
} = require('./express');

const configuredApps = new WeakSet();
const KOA_ROUTER_PREFIX_RE = /\(\?:\\\/\|\$\)$/;

function defaultShouldHandleError() {
    return true;
}

function rawSocketCarrier(raw) {
    if (!raw || typeof raw !== 'object') {
        return undefined;
    }
    try {
        return { socket: raw.socket };
    } catch (_) {
        return undefined;
    }
}

function adaptKoaRequest(ctx) {
    if (!ctx || typeof ctx !== 'object') {
        return null;
    }
    const raw = ctx.req;
    const koaReq = ctx.request;
    let protocol;
    try {
        protocol = typeof ctx.protocol === 'string' && ctx.protocol ? ctx.protocol : undefined;
    } catch (_) {
        protocol = undefined;
    }
    let trustedHost;
    try {
        trustedHost = typeof ctx.host === 'string' && ctx.host ? ctx.host : undefined;
    } catch (_) {
        trustedHost = undefined;
    }
    return {
        method: ctx.method || (raw && raw.method),
        url: ctx.url || (raw && raw.url),
        originalUrl: ctx.originalUrl || (koaReq && koaReq.originalUrl) || ctx.url || (raw && raw.url),
        headers: ctx.headers || (raw && raw.headers),
        body: koaReq && koaReq.body !== undefined ? koaReq.body : (raw && raw.body),
        protocol,
        _trustedHost: trustedHost,
        socket: raw && raw.socket,
    };
}

function findMatchedKoaRoute(ctx) {
    const matched = ctx && ctx.matched;
    if (!Array.isArray(matched) || matched.length === 0) {
        return null;
    }
    const method = typeof ctx.method === 'string' ? ctx.method.toUpperCase() : '';
    let fallback = null;
    for (let i = matched.length - 1; i >= 0; i -= 1) {
        const layer = matched[i];
        if (!layer || !layer.path) {
            continue;
        }
        const isRouteLayer = Array.isArray(layer.methods) && layer.methods.length > 0;
        if (isRouteLayer) {
            if (!method || layer.methods.includes(method)) {
                return layer.path;
            }
            if (!fallback) {
                fallback = layer.path;
            }
        }
    }
    return fallback;
}

function getKoaTransactionName(ctx, adaptedReq) {
    if (!ctx || typeof ctx !== 'object') {
        return undefined;
    }
    const method = typeof adaptedReq.method === 'string' && adaptedReq.method
        ? adaptedReq.method.toUpperCase()
        : '';
    let route = ctx._matchedRoute !== undefined ? ctx._matchedRoute : ctx.routerPath;
    if (typeof route === 'string' && KOA_ROUTER_PREFIX_RE.test(route)) {
        const fromMatched = findMatchedKoaRoute(ctx);
        if (fromMatched) {
            route = fromMatched;
        } else {
            const stripped = route.replace(KOA_ROUTER_PREFIX_RE, '');
            route = stripped ? `${stripped.replace(/\/+$/, '')}/*` : undefined;
        }
    }
    let pathPart;
    if (typeof route === 'string' && route) {
        const mount = typeof ctx.mountPath === 'string' && ctx.mountPath && ctx.mountPath !== '/'
            ? ctx.mountPath
            : '';
        if (mount && route !== mount && !route.startsWith(`${mount}/`)) {
            pathPart = joinRoutePath(mount, route);
        } else {
            pathPart = route.startsWith('/') ? route : `/${route}`;
        }
    } else if (route instanceof RegExp) {
        const mount = typeof ctx.mountPath === 'string' && ctx.mountPath && ctx.mountPath !== '/'
            ? ctx.mountPath
            : '';
        pathPart = joinRoutePath(mount, route);
    } else {
        pathPart = extractRawPathname(adaptedReq);
    }
    return method ? `${method} ${pathPart}` : pathPart;
}

function getKoaClientIp(ctx) {
    return getClientIp(ctx, rawSocketCarrier(ctx && ctx.req));
}

function makeRequestContext(ctx, app, requestData) {
    return {
        req: ctx,
        app,
        requestData,
        adapt: adaptKoaRequest,
        getTransaction: getKoaTransactionName,
        getClientIp: getKoaClientIp,
        apply: applyRequestToEvent,
    };
}

function attachKoaRequestScope(ctx, app, requestData, scopeBreadcrumbOpts, runNext) {
    try {
        cacheClientIp(ctx, rawSocketCarrier(ctx && ctx.req));
    } catch (_) {
        // never disrupt request handling
    }

    let active = null;
    try {
        active = scope.getActiveScope();
    } catch (_) {
        active = null;
    }
    if (active && active._requestContext && active._requestContext.req === ctx) {
        return runNext();
    }

    const requestContext = makeRequestContext(ctx, app, requestData);
    let requestScope = null;
    try {
        requestScope = scope.getActiveRequestScope(ctx && ctx.req);
    } catch (_) {
        requestScope = null;
    }
    if (requestScope && !requestScope._requestContext) {
        requestScope._requestContext = requestContext;
        if (scopeBreadcrumbOpts) {
            requestScope._options = scopeBreadcrumbOpts;
        }
        releaseRequestWhenOver(requestContext, ctx && ctx.res);
        return runNext();
    }

    return scope.runWithScope((forked) => {
        forked._requestContext = requestContext;
        releaseRequestWhenOver(requestContext, ctx && ctx.res);
        return runNext();
    }, scopeBreadcrumbOpts);
}

function setupKoaErrorHandler(client, app, options = {}) {
    try {
        if (!app || typeof app.on !== 'function') {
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

        if (typeof app.handleRequest === 'function') {
            const origHandleRequest = app.handleRequest;
            app.handleRequest = function monitorioKoaHandleRequest(ctx, fnMiddleware) {
                const self = this;
                return attachKoaRequestScope(
                    ctx,
                    self,
                    requestData,
                    scopeBreadcrumbOpts,
                    () => origHandleRequest.call(self, ctx, fnMiddleware),
                );
            };
        } else {
            const middleware = function monitorioKoaRequestMiddleware(ctx, next) {
                return attachKoaRequestScope(ctx, app, requestData, scopeBreadcrumbOpts, () => next());
            };
            if (Array.isArray(app.middleware)) {
                app.middleware.unshift(middleware);
            } else if (typeof app.use === 'function') {
                app.use(middleware);
            }
        }

        let callbackCalled = false;
        let shouldInvokeDefaultOnError = false;

        const errorHandler = function monitorioKoaErrorHandler(err, ctx) {
            try {
                if (err !== undefined && err !== null && !capture.wasSent(err)) {
                    let captureIt = false;
                    try {
                        captureIt = Boolean(shouldHandleError(err, ctx));
                    } catch (hookErr) {
                        sdkConsole.warn('Monitorio shouldHandleError threw an error:', hookErr);
                        captureIt = defaultShouldHandleError(err, ctx);
                    }
                    if (captureIt) {
                        capture.captureException(client, err, {
                            level: 'error',
                            mechanism: 'auto.middleware.koa',
                            handled: false,
                            _requestContext: ctx ? makeRequestContext(ctx, app, requestData) : undefined,
                        });
                    }
                }
            } catch (internalErr) {
                sdkConsole.warn('Monitorio Koa error handler failed:', internalErr);
            }
            const invokeDefault = callbackCalled
                ? shouldInvokeDefaultOnError
                : (typeof app.listenerCount === 'function' && app.listenerCount('error') === 1);
            if (invokeDefault && typeof app.onerror === 'function') {
                try {
                    app.onerror(err, ctx);
                } catch (_) {
                    // ignore default logger errors
                }
            }
        };

        if (typeof app.callback === 'function') {
            const origCallback = app.callback;
            app.callback = function monitorioKoaCallback() {
                if (!shouldInvokeDefaultOnError) {
                    const listeners = typeof this.listeners === 'function' ? this.listeners('error') : null;
                    if (listeners) {
                        if (listeners.length === 1 && listeners[0] === errorHandler) {
                            shouldInvokeDefaultOnError = true;
                        }
                    } else if (typeof this.listenerCount === 'function' && this.listenerCount('error') === 1) {
                        shouldInvokeDefaultOnError = true;
                    }
                }
                callbackCalled = true;
                return origCallback.apply(this, arguments);
            };
        }

        app.on('error', errorHandler);
    } catch (err) {
        sdkConsole.warn('Monitorio setupKoaErrorHandler failed:', err);
    }
}

module.exports = {
    defaultShouldHandleError,
    setupKoaErrorHandler,
};
