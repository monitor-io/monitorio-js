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

        client.setupHonoErrorHandler(app);
        client.setupHonoErrorHandler(app);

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
        expect(checkout.user).to.deep.equal({ id: 'u_1', ip_address: '203.0.113.9' });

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

        client.setupHonoErrorHandler(app);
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
        Monitorio('api_only').setupHonoErrorHandler(untouched);
        expect(untouched.onError).to.equal(origOnError);

        const events = collectEvents(2);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = new Hono();

        app.onError((err, c) => c.text(err.message, err.status || 500));
        client.setupHonoErrorHandler(app, { requestData: false });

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

    it('handles sub-app onError, bubbling, late setup, non-Error throws, numeric status filter, and filtered body', async () => {
        const events = collectEvents(10);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false, sendDefaultPii: true });

        const app = new Hono();
        client.setupHonoErrorHandler(app);
        const subOwn = new Hono();
        subOwn.onError((err, c) => c.text(`sub:${err.message}`, 500));
        subOwn.get('/orders/:id', () => { throw new Error('sub-own'); });
        app.route('/sub', subOwn);

        app.get('/sc400', () => { throw Object.assign(new Error('sc-400'), { statusCode: 400 }); });
        app.get('/str404', () => { throw Object.assign(new Error('str-404'), { status: '404' }); });
        app.get('/obj404', () => { throw { status: 404, message: 'obj-404' }; });
        app.get('/obj500', () => { throw { status: 500, message: 'obj-500' }; });
        app.get('/user-cause-404', () => { throw new Error('', { cause: { status: 404, body: 'upstream' } }); });
        app.post('/stalled-body', (c) => {
            c.req.bodyCache.json = new Promise(() => {});
            throw new Error('stalled-body-err');
        });
        app.post('/parsed/:id', async (c) => {
            await c.req.json();
            throw new Error('parsed-body');
        });
        app.post('/unparsed/:id', () => {
            throw new Error('unparsed-body');
        });

        expect((await app.request('/sub/orders/1')).status).to.equal(500);
        expect((await app.request('/sc400')).status).to.equal(500);
        expect((await app.request('/str404')).status).to.equal(500);
        await app.request('/obj404').catch(() => null);
        await app.request('/obj500').catch(() => null);
        expect((await app.request('/user-cause-404')).status).to.equal(500);
        expect((await app.request('/stalled-body', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"a":1}',
        })).status).to.equal(500);
        expect((await app.request('/parsed/1', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ password: 'pw', ok: 1 }),
        })).status).to.equal(500);
        expect((await app.request('/unparsed/2', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ password: 'pw2', ok: 2 }),
        })).status).to.equal(500);

        const parent = new Hono();
        parent.onError((_err, c) => c.text('main-custom', 503));
        const subBubble = new Hono();
        client.setupHonoErrorHandler(subBubble);
        subBubble.get('/boom', () => { throw new Error('sub-bubble'); });
        parent.route('/b', subBubble);
        const bubbleRes = await parent.request('/b/boom');
        expect(bubbleRes.status).to.equal(503);
        expect(await bubbleRes.text()).to.equal('main-custom');

        const lateApp = new Hono();
        lateApp.get('/ok', (c) => c.text('ok'));
        lateApp.get('/late-boom/:id', () => { throw new Error('after-first'); });
        expect((await lateApp.request('/ok')).status).to.equal(200);
        client.setupHonoErrorHandler(lateApp);
        expect((await lateApp.request('/late-boom/5')).status).to.equal(500);

        expect(await client.flush(1500)).to.equal(true);

        const byMsg = (msg) => events.find((e) => e.exception && e.exception.values[0].value === msg);
        expect(events.filter((e) => e.exception && e.exception.values[0].value === 'sub-own')).to.have.lengthOf(1);
        expect(byMsg('sub-own').transaction).to.equal('GET /sub/orders/:id');
        expect(byMsg('sc-400')).to.exist;
        expect(byMsg('str-404')).to.exist;
        expect(byMsg('obj-404')).to.be.undefined;
        expect(byMsg('obj-500')).to.exist;
        expect(events.find((e) => e.transaction === 'GET /user-cause-404')).to.exist;
        const stalledEv = byMsg('stalled-body-err');
        expect(stalledEv).to.exist;
        expect(stalledEv.request).to.not.have.property('data');
        expect(JSON.parse(byMsg('parsed-body').request.data)).to.deep.equal({ password: '[Filtered]', ok: 1 });
        expect(JSON.parse(byMsg('unparsed-body').request.data)).to.deep.equal({ password: '[Filtered]', ok: 2 });
        expect(byMsg('after-first').transaction).to.equal('GET /late-boom/:id');
    });

    it('validates X-Forwarded-For IPs, unwraps non-Error throws without stack frames, and passes context to shouldHandleError', async () => {
        const events = collectEvents(3);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false, sendDefaultPii: true });
        const app = new Hono();
        const seenContexts = [];

        client.setupHonoErrorHandler(app, {
            shouldHandleError: (err, c) => {
                seenContexts.push({ path: c && c.req && c.req.path, status: err && err.status });
                if (c && c.req && c.req.path === '/ignored') {
                    return false;
                }
                return err.status === undefined || err.status < 300 || err.status >= 500;
            },
        });
        app.get('/xff-invalid', () => { throw new Error('invalid-xff'); });
        app.get('/xff-ipv6', () => { throw new Error('valid-ipv6'); });
        app.get('/ignored', () => { throw new Error('ignored-by-context'); });
        app.get('/no-stack-404', () => { throw { status: 404, message: 'obj-no-stack-404' }; });
        app.get('/no-stack-500', () => { throw { status: 500, message: 'obj-no-stack-500' }; });

        await withHono(app, async (port) => {
            await send(port, { path: '/xff-invalid', headers: { 'x-forwarded-for': 'not-an-ip; <script>alert(1)</script>' } });
            await send(port, { path: '/xff-ipv6', headers: { 'x-forwarded-for': '[2001:db8::1]:443' } });
            await send(port, { path: '/ignored' });

            const prevLimit = Error.stackTraceLimit;
            Error.stackTraceLimit = 0;
            try {
                await send(port, { path: '/no-stack-404' });
                await send(port, { path: '/no-stack-500' });
            } finally {
                Error.stackTraceLimit = prevLimit;
            }
            await client.flush();
        });

        const byMsg = (msg) => events.find((e) => e.exception && e.exception.values[0].value === msg);
        expect(byMsg('invalid-xff').user.ip_address).to.equal('127.0.0.1');
        expect(byMsg('valid-ipv6').user.ip_address).to.equal('2001:db8::1');
        expect(byMsg('ignored-by-context')).to.be.undefined;
        expect(byMsg('obj-no-stack-404')).to.be.undefined;
        expect(byMsg('obj-no-stack-500')).to.exist;
        expect(seenContexts.some((entry) => entry.path === '/ignored')).to.equal(true);
    });
});
