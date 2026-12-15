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
const injectScopeParents = new WeakMap();

function parseFastifyErrorStatus(value) {
    if (typeof value === 'number') {
        return value >= 400 && value <= 599 ? value : undefined;
    }
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);
        if (parsed >= 400 && parsed <= 599) {
            return parsed;
        }
    }
    return undefined;
}

function getFastifyErrorStatus(error, reply) {
    let status = 500;
    try {
        const replyStatus = parseFastifyErrorStatus(reply && reply.statusCode);
        if (replyStatus !== undefined) {
            status = replyStatus;
        }
    } catch (_) {
        // ignore
    }
    if (error && typeof error === 'object') {
        try {
            const sc = parseFastifyErrorStatus(error.statusCode);
            if (sc !== undefined) {
                return sc;
            }
        } catch (_) {
            // ignore
        }
        try {
            const st = parseFastifyErrorStatus(error.status);
            if (st !== undefined) {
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

function wrapInjectChain(chain, scopeBreadcrumbOpts) {
    if (!chain || typeof chain !== 'object' || typeof chain.end !== 'function') {
        return chain;
    }
    let started = false;
    const origEnd = chain.end;
    chain.end = function monitorioFastifyInjectEnd(cb) {
        if (started) {
            return origEnd.apply(this, arguments);
        }
        started = true;
        const self = this;
        const parentStore = scope.getActiveStore();
        const callArgs = typeof cb === 'function'
            ? [function monitorioFastifyInjectCb() {
                const cbSelf = this;
                const cbArgs = arguments;
                return scope.runInStore(parentStore, () => cb.apply(cbSelf, cbArgs));
            }]
            : arguments;
        return scope.runWithScope((forked) => {
            injectScopeParents.set(forked, parentStore);
            return origEnd.apply(self, callArgs);
        }, scopeBreadcrumbOpts);
    };

    const promiseMethods = ['then', 'catch', 'finally'];
    for (let i = 0; i < promiseMethods.length; i += 1) {
        const method = promiseMethods[i];
        if (typeof chain[method] === 'function') {
            const orig = chain[method];
            chain[method] = function monitorioFastifyInjectThenable() {
                if (!started) {
                    this.end();
                }
                return orig.apply(this, arguments);
            };
        }
    }
    return chain;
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
                    || (active && injectScopeParents.has(active) ? active : null);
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

        if (typeof fastify.ready === 'function') {
            const origReady = fastify.ready;
            fastify.ready = function monitorioFastifyReady(cb) {
                const active = scope.getActiveScope();
                if (!active || active._requestContext || !injectScopeParents.has(active)) {
                    return origReady.apply(this, arguments);
                }
                const parentStore = injectScopeParents.get(active);
                const self = this;
                if (typeof cb === 'function') {
                    return scope.runInStore(parentStore, () => origReady.call(self, function monitorioFastifyReadyCb(err) {
                        const cbSelf = this;
                        const cbArgs = arguments;
                        if (err) {
                            return cb.apply(cbSelf, cbArgs);
                        }
                        return scope.runInStore(parentStore, () => scope.runWithScope((forked) => {
                            injectScopeParents.set(forked, parentStore);
                            return cb.apply(cbSelf, cbArgs);
                        }, scopeBreadcrumbOpts));
                    }));
                }
                return scope.runInStore(parentStore, () => origReady.apply(self, arguments));
            };
        }

        if (typeof fastify.inject === 'function') {
            const origInject = fastify.inject;
            fastify.inject = function monitorioFastifyInject(_opts, cb) {
                if (typeof cb === 'function') {
                    const self = this;
                    const args = Array.prototype.slice.call(arguments);
                    const parentStore = scope.getActiveStore();
                    args[1] = function monitorioFastifyInjectCb() {
                        const cbSelf = this;
                        const cbArgs = arguments;
                        return scope.runInStore(parentStore, () => cb.apply(cbSelf, cbArgs));
                    };
                    return scope.runWithScope((forked) => {
                        injectScopeParents.set(forked, parentStore);
                        return origInject.apply(self, args);
                    }, scopeBreadcrumbOpts);
                }
                const chain = origInject.apply(this, arguments);
                return wrapInjectChain(chain, scopeBreadcrumbOpts);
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
