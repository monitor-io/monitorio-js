const chai = require('chai');
const http = require('http');
const Koa = require('koa');
const Router = require('@koa/router');
const nock = require('nock');
const zlib = require('zlib');
const Monitorio = require('../lib/monitorio');
const capture = require('../lib/capture');

const { expect } = chai;

function decodeEvent(rawBody) {
    const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'hex');
    return JSON.parse(zlib.gunzipSync(buf).toString('utf8').trim().split('\n')[2]);
}

function collectEvents(count) {
    const events = [];
    nock('https://ingest.monitor.io').post('/e').times(count).reply(200, (_, body) => {
        events.push(decodeEvent(body));
        return {};
    });
    return events;
}

function send(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const payload = body !== null ? Buffer.from(body) : null;
        const reqHeaders = payload ? Object.assign({ 'content-length': payload.length }, headers) : headers;
        const req = http.request({ hostname: '127.0.0.1', port, method, path, headers: reqHeaders }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

function withKoa(app, fn) {
    return new Promise((resolve, reject) => {
        const server = app.listen(0, '127.0.0.1', () => {
            Promise.resolve().then(() => fn(server.address().port))
                .then((val) => server.close(() => resolve(val)), (err) => server.close(() => reject(err)));
        });
    });
}

function readJsonBody(req) {
    return new Promise((resolve) => {
        let data = '';
        req.on('data', (c) => { data += c; });
        req.on('end', () => {
            try { resolve(data ? JSON.parse(data) : undefined); } catch (_) { resolve(data); }
        });
    });
}

describe('Koa integration', () => {
    beforeEach(() => {
        capture.resetDefaultScope();
        capture.resetContextCache();
        nock.disableNetConnect();
        nock.enableNetConnect('127.0.0.1');
    });

    afterEach(() => {
        capture.resetDefaultScope();
        nock.cleanAll();
        nock.enableNetConnect();
    });

    it('captures emitted errors including ctx.throw(400) with request context, route templates, and middleware scope', async () => {
        const events = collectEvents(4);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = new Koa();
        const router = new Router();

        app.use(async (ctx, next) => {
            client.setUser({ id: 'u_1', ip_address: '{{auto}}' });
            client.setTag('layer', 'koa');
            if (ctx.method === 'POST') {
                ctx.request.body = await readJsonBody(ctx.req);
            }
            await next();
        });

        router.post('/orders/:orderId/checkout', () => {
            throw new Error('checkout boom');
        });
        router.get('/client-error/:id', (ctx) => {
            ctx.throw(400, 'bad input');
        });
        router.get('/msg/:id', (ctx) => {
            client.captureMessage('koa note', { level: 'warning' });
            ctx.body = 'ok';
        });

        const hookRouter = new Router({ prefix: '/hook-error' });
        hookRouter.use(async () => { throw new Error('middleware exploded'); });
        hookRouter.get('/:id', (ctx) => { ctx.body = 'ok'; });

        app.use(router.routes()).use(router.allowedMethods());
        app.use(hookRouter.routes());

        client.setupKoaErrorHandler(app);
        client.setupKoaErrorHandler(app);

        await withKoa(app, async (port) => {
            const res = await send(port, {
                method: 'POST',
                path: '/orders/42/checkout?coupon=SAVE10&token=secret',
                headers: {
                    'content-type': 'application/json',
                    authorization: 'Bearer top-secret',
                    cookie: 'session_id=s1; theme=dark',
                    'x-forwarded-for': '203.0.113.9',
                    'user-agent': 'test-client/1.0',
                },
                body: JSON.stringify({ password: 'p1', note: 'hi' }),
            });
            expect(res.status).to.equal(500);

            expect((await send(port, { path: '/client-error/1' })).status).to.equal(400);
            expect((await send(port, { path: '/hook-error/5' })).status).to.equal(500);
            expect((await send(port, { path: '/msg/9' })).status).to.equal(200);
            expect((await send(port, { path: '/does-not-exist' })).status).to.equal(404);
            await client.flush();
        });

        expect(events).to.have.lengthOf(4);

        const checkout = events.find((e) => e.exception && e.exception.values[0].value === 'checkout boom');
        expect(checkout.exception.values[0].mechanism).to.deep.equal({ type: 'auto.middleware.koa', handled: false });
        expect(checkout.transaction).to.equal('POST /orders/:orderId/checkout');
        expect(checkout.request.method).to.equal('POST');
        expect(checkout.request.url).to.match(/^http:\/\/127\.0\.0\.1:\d+\/orders\/42\/checkout\?coupon=\[Filtered\]&token=\[Filtered\]$/);
        expect(checkout.request.query_string).to.equal('coupon=[Filtered]&token=[Filtered]');
        expect(checkout.request.headers.authorization).to.equal('[Filtered]');
        expect(checkout.request.headers['user-agent']).to.equal('test-client/1.0');
        expect(checkout.request.headers).to.not.have.property('cookie');
        expect(checkout.request.headers).to.not.have.property('x-forwarded-for');
        expect(checkout.request).to.not.have.property('data');
        expect(checkout.tags).to.deep.equal({ layer: 'koa' });
        expect(checkout.user).to.deep.equal({ id: 'u_1', ip_address: '127.0.0.1' });

        const clientErr = events.find((e) => e.exception && e.exception.values[0].value === 'bad input');
        expect(clientErr.exception.values[0].mechanism).to.deep.equal({ type: 'auto.middleware.koa', handled: false });
        expect(clientErr.transaction).to.equal('GET /client-error/:id');

        const hookErr = events.find((e) => e.exception && e.exception.values[0].value === 'middleware exploded');
        expect(hookErr.transaction).to.equal('GET /hook-error/:id');

        const msg = events.find((e) => e.message && e.message.formatted === 'koa note');
        expect(msg.transaction).to.equal('GET /msg/:id');
        expect(msg.tags).to.deep.equal({ layer: 'koa' });
    });

    it('isolates concurrent request scopes and scrubs body/cookies with sendDefaultPii', async () => {
        const events = collectEvents(2);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false, sendDefaultPii: true });
        const app = new Koa();
        const router = new Router();

        app.use(async (ctx, next) => {
            const who = ctx.get('x-user') || 'anon';
            client.setUser({ id: who, ip_address: '{{auto}}' });
            client.setTag('who', who);
            if (ctx.method === 'POST') {
                ctx.request.body = await readJsonBody(ctx.req);
            }
            await next();
        });
        router.post('/work/:id', async (ctx) => {
            await new Promise((r) => setTimeout(r, ctx.params.id === '1' ? 30 : 5));
            throw new Error(`boom-${ctx.params.id}`);
        });
        app.use(router.routes());
        client.setupKoaErrorHandler(app);

        await withKoa(app, async (port) => {
            await Promise.all([
                send(port, {
                    method: 'POST',
                    path: '/work/1?plan=pro&token=abc',
                    headers: { 'content-type': 'application/json', 'x-user': 'alice', cookie: 'session_id=s1; theme=dark' },
                    body: JSON.stringify({ password: 'secret', note: 'hi' }),
                }),
                send(port, {
                    method: 'POST',
                    path: '/work/2',
                    headers: { 'content-type': 'application/json', 'x-user': 'bob' },
                    body: JSON.stringify({ note: 'yo' }),
                }),
            ]);
            await client.flush();
        });

        const alice = events.find((e) => e.exception.values[0].value === 'boom-1');
        const bob = events.find((e) => e.exception.values[0].value === 'boom-2');
        expect(alice.user).to.deep.equal({ id: 'alice', ip_address: '127.0.0.1' });
        expect(alice.tags).to.deep.equal({ who: 'alice' });
        expect(alice.request.query_string).to.equal('plan=pro&token=[Filtered]');
        expect(alice.request.cookies).to.deep.equal({ session_id: '[Filtered]', theme: 'dark' });
        expect(JSON.parse(alice.request.data)).to.deep.equal({ password: '[Filtered]', note: 'hi' });
        expect(bob.user).to.deep.equal({ id: 'bob', ip_address: '127.0.0.1' });
        expect(bob.tags).to.deep.equal({ who: 'bob' });
    });

    it('supports shouldHandleError, requestData: false, releases request after finish, and is a no-op without ingestKey', async () => {
        const untouched = new Koa();
        const origHandle = untouched.handleRequest;
        Monitorio('api_only').setupKoaErrorHandler(untouched);
        expect(untouched.handleRequest).to.equal(origHandle);
        expect(untouched.listenerCount('error')).to.equal(0);

        const events = collectEvents(2);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = new Koa();
        const router = new Router();

        router.get('/e400', (ctx) => { ctx.throw(400, 'skip me'); });
        router.get('/e500', () => { throw new Error('keep me'); });
        router.get('/late', (ctx) => {
            setTimeout(() => client.captureMessage('after finish'), 30);
            ctx.body = 'ok';
        });
        app.use(router.routes());
        client.setupKoaErrorHandler(app, {
            shouldHandleError: (err) => !err.status || err.status >= 500,
            requestData: false,
        });

        await withKoa(app, async (port) => {
            expect((await send(port, { path: '/e400' })).status).to.equal(400);
            expect((await send(port, { path: '/e500?a=1', headers: { authorization: 'Bearer x' } })).status).to.equal(500);
            expect((await send(port, { path: '/late' })).status).to.equal(200);
            await new Promise((r) => setTimeout(r, 80));
            await client.flush();
        });

        const errEv = events.find((e) => e.exception && e.exception.values[0].value === 'keep me');
        expect(errEv.request).to.not.have.any.keys('headers', 'cookies', 'query_string', 'data');
        expect(errEv.request.url).to.not.include('?');

        const lateEv = events.find((e) => e.message && e.message.formatted === 'after finish');
        expect(lateEv).to.not.have.property('request');
        expect(lateEv).to.not.have.property('transaction');
    });

    it('preserves Koa default error logging when no other error listener is registered', async () => {
        const events = collectEvents(3);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });

        const app = new Koa();
        const defaultLogged = [];
        const origOnError = app.onerror;
        app.onerror = function (err, ctx) {
            if (!this.silent) {
                defaultLogged.push(`${err.message}:${ctx && ctx.path}`);
            }
            return origOnError.call(Object.assign(Object.create(this), { silent: true }), err);
        };
        client.setupKoaErrorHandler(app);
        app.use(() => { throw new Error('default-log-check'); });

        const customApp = new Koa();
        const customDefaultLogged = [];
        const customUserLogged = [];
        customApp.onerror = (err) => { customDefaultLogged.push(err.message); };
        client.setupKoaErrorHandler(customApp);
        customApp.on('error', (err) => { customUserLogged.push(err.message); });
        customApp.use(() => { throw new Error('custom-listener-check'); });

        const laterApp = new Koa();
        const laterDefaultLogged = [];
        const laterUserLogged = [];
        laterApp.onerror = (err, ctx) => { laterDefaultLogged.push(`${err.message}:${ctx && ctx.path}`); };
        client.setupKoaErrorHandler(laterApp);
        laterApp.use(() => { throw new Error('later-listener-check'); });

        await withKoa(app, async (port) => {
            expect((await send(port, { path: '/check' })).status).to.equal(500);
        });
        await withKoa(customApp, async (port) => {
            expect((await send(port, { path: '/' })).status).to.equal(500);
        });
        await withKoa(laterApp, async (port) => {
            laterApp.on('error', (err) => { laterUserLogged.push(err.message); });
            expect((await send(port, { path: '/later' })).status).to.equal(500);
        });
        await client.flush();

        expect(defaultLogged).to.deep.equal(['default-log-check:/check']);
        expect(customDefaultLogged).to.deep.equal([]);
        expect(customUserLogged).to.deep.equal(['custom-listener-check']);
        expect(laterDefaultLogged).to.deep.equal(['later-listener-check:/later']);
        expect(laterUserLogged).to.deep.equal(['later-listener-check']);
        expect(events).to.have.lengthOf(3);
    });

    it('passes ctx to shouldHandleError and joins sibling mountPath prefixes safely', async () => {
        const events = collectEvents(1);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = new Koa();
        app.silent = true;
        const seenPaths = [];

        app.use((ctx) => {
            if (ctx.path === '/ignored') {
                throw new Error('koa-ignored');
            }
            ctx.mountPath = '/api';
            ctx._matchedRoute = '/api-v2/:id';
            throw new Error('koa-mount-prefix');
        });
        client.setupKoaErrorHandler(app, {
            shouldHandleError: (_err, ctx) => {
                seenPaths.push(ctx && ctx.path);
                return !ctx || ctx.path !== '/ignored';
            },
        });

        await withKoa(app, async (port) => {
            expect((await send(port, { path: '/ignored' })).status).to.equal(500);
            expect((await send(port, { path: '/api/api-v2/42' })).status).to.equal(500);
            await client.flush();
        });

        expect(seenPaths).to.deep.equal(['/ignored', '/api/api-v2/42']);
        expect(events).to.have.lengthOf(1);
        expect(events[0].transaction).to.equal('GET /api/api-v2/:id');
    });
});
