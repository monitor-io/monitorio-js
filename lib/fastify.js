const capture = require('./capture');
const scope = require('./scope');
const { sdkConsole } = require('./breadcrumbs');
const {
    normalizeRequestDataOptions,
    extractRawPathname,
    applyRequestToEvent,
    cacheClientIp,
    getClientIp,
    releaseRequestWhenOver,
} = require('./express');

const configuredApps = new WeakSet();
const injectScopes = new WeakSet();

function getFastifyErrorStatus(error, reply) {
    let status = 500;
    try {
        const replyStatus = reply && typeof reply.statusCode === 'number' ? reply.statusCode : undefined;
        if (replyStatus >= 400 && replyStatus <= 599) {
            status = replyStatus;
        }
    } catch (_) {
        // ignore
    }
    if (error && typeof error === 'object') {
        try {
            const sc = error.statusCode;
            if (typeof sc === 'number' && sc >= 400 && sc <= 599) {
                return sc;
            }
        } catch (_) {
            // ignore
        }
        try {
            const st = error.status;
            if (typeof st === 'number' && st >= 400 && st <= 599) {
                return st;
            }
        } catch (_) {
            // ignore
        }
    }
    return status;
}

function defaultShouldHandleError(error, _request, reply) {
    return getFastifyErrorStatus(error, reply) >= 500;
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

function adaptFastifyRequest(request) {
    if (!request || typeof request !== 'object') {
        return null;
    }
    const raw = request.raw;
    let protocol;
    try {
        protocol = typeof request.protocol === 'string' && request.protocol ? request.protocol : undefined;
    } catch (_) {
        protocol = undefined;
    }
    let trustedHost;
    try {
        if (typeof request.host === 'string' && request.host) {
            trustedHost = request.host;
        } else if (typeof request.hostname === 'string' && request.hostname) {
            trustedHost = request.hostname;
        }
    } catch (_) {
        trustedHost = undefined;
    }
    let socket;
    try {
        socket = raw && raw.socket;
    } catch (_) {
        socket = undefined;
    }
    return {
        method: request.method || (raw && raw.method),
        url: request.url || (raw && raw.url),
        originalUrl: request.originalUrl || request.url || (raw && raw.url),
        headers: request.headers || (raw && raw.headers),
        cookies: request.cookies && typeof request.cookies === 'object' && !Array.isArray(request.cookies)
            ? request.cookies
            : undefined,
        body: request.body,
        protocol,
        _trustedHost: trustedHost,
        socket,
    };
}

function getFastifyTransactionName(request, adaptedReq) {
    if (!request || typeof request !== 'object') {
        return undefined;
    }
    const method = typeof adaptedReq.method === 'string' && adaptedReq.method
        ? adaptedReq.method.toUpperCase()
        : '';
    let routeUrl;
    try {
        if (request.routeOptions && typeof request.routeOptions.url === 'string' && request.routeOptions.url) {
            routeUrl = request.routeOptions.url;
        } else if (!request.routeOptions && typeof request.routerPath === 'string' && request.routerPath) {
            routeUrl = request.routerPath;
        }
    } catch (_) {
        routeUrl = undefined;
    }
    const pathPart = routeUrl || extractRawPathname(adaptedReq);
    return method ? `${method} ${pathPart}` : pathPart;
}

function getFastifyClientIp(request) {
    return getClientIp(request, rawSocketCarrier(request && request.raw));
}

function makeRequestContext(request, requestData) {
    return {
        req: request,
        app: null,
        requestData,
        adapt: adaptFastifyRequest,
        getTransaction: getFastifyTransactionName,
        getClientIp: getFastifyClientIp,
        apply: applyRequestToEvent,
    };
}

function setupFastifyErrorHandler(client, fastify, options = {}) {
    try {
        if (!fastify || typeof fastify.addHook !== 'function') {
            return;
        }
        if (!client || !client._transport || !client._transport._credentials()) {
            return;
        }
        if (configuredApps.has(fastify)) {
            return;
        }

        const opts = options && typeof options === 'object' ? options : {};
        const requestData = normalizeRequestDataOptions(opts.requestData, client._sendDefaultPii);
        const shouldHandleError = typeof opts.shouldHandleError === 'function'
            ? opts.shouldHandleError
            : defaultShouldHandleError;
        const scopeBreadcrumbOpts = client._scopeBreadcrumbOpts || null;

        fastify.addHook('onRequest', function monitorioFastifyRequest(request, reply, done) {
            let requestContext = null;
            try {
                cacheClientIp(request, rawSocketCarrier(request && request.raw));
                const active = scope.getActiveScope();
                if (active && active._requestContext && active._requestContext.req === request) {
                    done();
                    return;
                }
                requestContext = makeRequestContext(request, requestData);
                const requestScope = scope.getActiveRequestScope(request && request.raw)
                    || (active && injectScopes.has(active) ? active : null);
                if (requestScope && !requestScope._requestContext) {
                    requestScope._requestContext = requestContext;
                    if (scopeBreadcrumbOpts) {
                        requestScope._options = scopeBreadcrumbOpts;
                    }
                    releaseRequestWhenOver(requestContext, reply && reply.raw);
                    done();
                    return;
                }
            } catch (_) {
                done();
                return;
            }

            scope.runWithScope((forked) => {
                forked._requestContext = requestContext;
                releaseRequestWhenOver(requestContext, reply && reply.raw);
                done();
            }, scopeBreadcrumbOpts);
        });

        fastify.addHook('onError', function monitorioFastifyErrorHandler(request, reply, error, done) {
            try {
                if (error !== undefined && error !== null && !capture.wasSent(error)) {
                    let captureIt = false;
                    try {
                        captureIt = Boolean(shouldHandleError(error, request, reply));
                    } catch (hookErr) {
                        sdkConsole.warn('Monitorio shouldHandleError threw an error:', hookErr);
                        captureIt = defaultShouldHandleError(error, request, reply);
                    }
                    if (captureIt) {
                        capture.captureException(client, error, {
                            level: 'error',
                            mechanism: 'auto.function.fastify',
                            handled: false,
                            _requestContext: makeRequestContext(request, requestData),
                        });
                    }
                }
            } catch (internalErr) {
                sdkConsole.warn('Monitorio Fastify error handler failed:', internalErr);
            }
            done();
        });

        if (typeof fastify.inject === 'function') {
            const origInject = fastify.inject;
            fastify.inject = function monitorioFastifyInject() {
                const self = this;
                const args = arguments;
                if (args.length === 0) {
                    const chain = origInject.apply(self, args);
                    if (chain && typeof chain.end === 'function') {
                        const origEnd = chain.end;
                        chain.end = function monitorioFastifyInjectEnd() {
                            const chainSelf = this;
                            const endArgs = arguments;
                            return scope.runWithScope((forked) => {
                                injectScopes.add(forked);
                                return origEnd.apply(chainSelf, endArgs);
                            }, scopeBreadcrumbOpts);
                        };
                    }
                    return chain;
                }
                return scope.runWithScope((forked) => {
                    injectScopes.add(forked);
                    return origInject.apply(self, args);
                }, scopeBreadcrumbOpts);
            };
        }

        configuredApps.add(fastify);
    } catch (err) {
        sdkConsole.warn('Monitorio setupFastifyErrorHandler failed:', err);
    }
}

module.exports = {
    defaultShouldHandleError,
    setupFastifyErrorHandler,
};
