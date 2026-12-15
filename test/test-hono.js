const chai = require('chai');
const http = require('http');
const { Hono } = require('hono');
const { HTTPException } = require('hono/http-exception');
const { serve } = require('@hono/node-server');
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

async function withHono(app, fn) {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
    const { port } = server.address();
    try {
        return await fn(port);
    } finally {
        await new Promise((r) => server.close(r));
    }
}

describe('Hono integration', () => {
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

    it('captures route and middleware errors with request context, route templates, and custom onError', async () => {
        const events = collectEvents(3);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = new Hono();
        const customHandled = [];

        client.honoErrorHandler(app);
        client.honoErrorHandler(app);

        app.use(async (c, next) => {
            client.setUser({ id: 'u_1', ip_address: '{{auto}}' });
            client.setTag('layer', 'hono');
            await next();
        });
        app.post('/orders/:orderId/checkout', () => {
            throw new Error('checkout boom');
        });
        app.use('/hook-error/*', async () => {
            throw new Error('middleware exploded');
        });
        app.get('/hook-error/:id', (c) => c.text('ok'));
        app.get('/msg/:id', (c) => {
            client.captureMessage('hono note', { level: 'warning' });
            return c.text('ok');
        });
        app.onError((err, c) => {
            customHandled.push(err.message);
            return c.json({ custom: err.message }, 500);
        });

        await withHono(app, async (port) => {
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
            expect(JSON.parse(res.body)).to.deep.equal({ custom: 'checkout boom' });

            expect((await send(port, { path: '/hook-error/1' })).status).to.equal(500);
            expect((await send(port, { path: '/msg/9' })).status).to.equal(200);
            expect((await send(port, { path: '/does-not-exist' })).status).to.equal(404);
            await client.flush();
        });

        expect(customHandled).to.deep.equal(['checkout boom', 'middleware exploded']);
        expect(events).to.have.lengthOf(3);

        const checkout = events.find((e) => e.exception && e.exception.values[0].value === 'checkout boom');
        expect(checkout.exception.values[0].mechanism).to.deep.equal({ type: 'auto.http.hono.context_error', handled: false });
        expect(checkout.transaction).to.equal('POST /orders/:orderId/checkout');
        expect(checkout.request.method).to.equal('POST');
        expect(checkout.request.url).to.match(/^http:\/\/127\.0\.0\.1:\d+\/orders\/42\/checkout\?coupon=\[Filtered\]&token=\[Filtered\]$/);
        expect(checkout.request.query_string).to.equal('coupon=[Filtered]&token=[Filtered]');
        expect(checkout.request.headers.authorization).to.equal('[Filtered]');
        expect(checkout.request.headers['user-agent']).to.equal('test-client/1.0');
        expect(checkout.request.headers).to.not.have.property('cookie');
        expect(checkout.request.headers).to.not.have.property('x-forwarded-for');
        expect(checkout.tags).to.deep.equal({ layer: 'hono' });
        expect(checkout.user).to.deep.equal({ id: 'u_1', ip_address: '127.0.0.1' });

        const hookErr = events.find((e) => e.exception && e.exception.values[0].value === 'middleware exploded');
        expect(hookErr.exception.values[0].mechanism).to.deep.equal({ type: 'auto.http.hono.context_error', handled: false });
        expect(hookErr.transaction).to.equal('GET /hook-error/*');

        const msg = events.find((e) => e.message && e.message.formatted === 'hono note');
        expect(msg.transaction).to.equal('GET /msg/:id');
        expect(msg.tags).to.deep.equal({ layer: 'hono' });
    });

    it('isolates concurrent request scopes and applies sendDefaultPii options', async () => {
        const events = collectEvents(2);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false, sendDefaultPii: true });
        const app = new Hono();

        client.honoErrorHandler(app);
        app.use(async (c, next) => {
            const who = c.req.header('x-user') || 'anon';
            client.setUser({ id: who, ip_address: '{{auto}}' });
            client.setTag('who', who);
            await next();
        });
        app.get('/work/:id', async (c) => {
            const id = c.req.param('id');
            await new Promise((r) => setTimeout(r, id === '1' ? 30 : 5));
            throw new Error(`boom-${id}`);
        });
        app.onError((err, c) => c.text(err.message, 500));

        await withHono(app, async (port) => {
            await Promise.all([
                send(port, {
                    path: '/work/1?plan=pro&token=abc',
                    headers: { 'x-user': 'alice', cookie: 'session_id=s1; theme=dark' },
                }),
                send(port, {
                    path: '/work/2',
                    headers: { 'x-user': 'bob' },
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
        expect(bob.user).to.deep.equal({ id: 'bob', ip_address: '127.0.0.1' });
        expect(bob.tags).to.deep.equal({ who: 'bob' });
    });

    it('skips 300-499 HTTPException by default, supports requestData: false, releases request, and is a no-op without ingestKey', async () => {
        const untouched = new Hono();
        const origOnError = untouched.onError;
        Monitorio('api_only').honoErrorHandler(untouched);
        expect(untouched.onError).to.equal(origOnError);

        const events = collectEvents(2);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = new Hono();

        app.onError((err, c) => c.text(err.message, err.status || 500));
        client.honoErrorHandler(app, { requestData: false });

        app.get('/e400', () => {
            throw new HTTPException(400, { message: 'bad input' });
        });
        app.get('/e503', () => {
            throw new HTTPException(503, { message: 'service down' });
        });
        app.get('/late', (c) => {
            setTimeout(() => client.captureMessage('after finish'), 30);
            return c.text('ok');
        });

        await withHono(app, async (port) => {
            expect((await send(port, { path: '/e400' })).status).to.equal(400);
            expect((await send(port, { path: '/e503?a=1', headers: { authorization: 'Bearer x' } })).status).to.equal(503);
            expect((await send(port, { path: '/late' })).status).to.equal(200);
            await new Promise((r) => setTimeout(r, 80));
            await client.flush();
        });

        const errEv = events.find((e) => e.exception && e.exception.values[0].value === 'service down');
        expect(errEv.request).to.not.have.any.keys('headers', 'cookies', 'query_string', 'data');
        expect(errEv.request.url).to.not.include('?');

        const lateEv = events.find((e) => e.message && e.message.formatted === 'after finish');
        expect(lateEv).to.not.have.property('request');
        expect(lateEv).to.not.have.property('transaction');
    });
});
