const chai = require('chai');
const Fastify = require('fastify');
const http = require('http');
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

async function withFastify(app, fn) {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address();
    try {
        return await fn(port);
    } finally {
        await app.close();
    }
}

describe('Fastify integration', () => {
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

    it('captures route, hook, and reply errors with request context, scrubbed headers, and route transactions', async () => {
        const events = collectEvents(5);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = Fastify({ logger: false });
        const customHandled = [];

        app.addHook('onRequest', async (req) => {
            client.setUser({ id: 'u_1', ip_address: '{{auto}}' });
            if (req.url === '/early-hook') {
                throw new Error('early onRequest boom');
            }
        });
        app.setErrorHandler((err, _req, reply) => {
            customHandled.push(err.message);
            reply.code(err.statusCode || 500).send({ custom: err.message });
        });

        app.post('/orders/:orderId/checkout', async () => {
            throw new Error('checkout boom');
        });
        app.get('/pre/:id', {
            preHandler: async () => { throw new Error('preHandler boom'); },
        }, async () => 'ok');
        app.get('/reply/:id', async (_req, reply) => {
            reply.send(new Error('reply boom'));
        });
        app.get('/msg/:id', async (_req, reply) => {
            client.captureMessage('order note', { level: 'warning' });
            reply.send('ok');
        });

        client.setupFastifyErrorHandler(app);
        client.setupFastifyErrorHandler(app);

        await withFastify(app, async (port) => {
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

            expect((await send(port, { path: '/early-hook' })).status).to.equal(500);
            expect((await send(port, { path: '/pre/7' })).status).to.equal(500);
            expect((await send(port, { path: '/reply/9' })).status).to.equal(500);
            expect((await send(port, { path: '/msg/5' })).status).to.equal(200);
            expect((await send(port, { path: '/does-not-exist' })).status).to.equal(404);
            await client.flush();
        });

        expect(customHandled).to.deep.equal(['checkout boom', 'early onRequest boom', 'preHandler boom', 'reply boom']);
        expect(events).to.have.lengthOf(5);

        const checkout = events.find((e) => e.exception && e.exception.values[0].value === 'checkout boom');
        expect(checkout.exception.values[0].mechanism).to.deep.equal({ type: 'auto.function.fastify', handled: false });
        expect(checkout.transaction).to.equal('POST /orders/:orderId/checkout');
        expect(checkout.request.method).to.equal('POST');
        expect(checkout.request.url).to.match(/^http:\/\/127\.0\.0\.1:\d+\/orders\/42\/checkout\?coupon=\[Filtered\]&token=\[Filtered\]$/);
        expect(checkout.request.query_string).to.equal('coupon=[Filtered]&token=[Filtered]');
        expect(checkout.request.headers.authorization).to.equal('[Filtered]');
        expect(checkout.request.headers['user-agent']).to.equal('test-client/1.0');
        expect(checkout.request.headers).to.not.have.property('cookie');
        expect(checkout.request.headers).to.not.have.property('x-forwarded-for');
        expect(checkout.request).to.not.have.property('data');
        expect(checkout.user).to.deep.equal({ id: 'u_1', ip_address: '127.0.0.1' });

        const early = events.find((e) => e.exception && e.exception.values[0].value === 'early onRequest boom');
        expect(early.exception.values[0].mechanism).to.deep.equal({ type: 'auto.function.fastify', handled: false });
        expect(early.transaction).to.equal('GET /early-hook');

        const pre = events.find((e) => e.exception && e.exception.values[0].value === 'preHandler boom');
        expect(pre.transaction).to.equal('GET /pre/:id');

        const rep = events.find((e) => e.exception && e.exception.values[0].value === 'reply boom');
        expect(rep.transaction).to.equal('GET /reply/:id');

        const msg = events.find((e) => e.message && e.message.formatted === 'order note');
        expect(msg.transaction).to.equal('GET /msg/:id');
        expect(msg.request.method).to.equal('GET');
    });

    it('isolates concurrent request scopes and applies sendDefaultPii and requestData options', async () => {
        const events = collectEvents(2);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false, sendDefaultPii: true });
        const app = Fastify({ logger: false });

        app.addHook('onRequest', async (req) => {
            const who = req.headers['x-user'] || 'anon';
            client.setUser({ id: who, ip_address: '{{auto}}' });
            client.setTag('who', who);
        });
        app.post('/work/:id', async (req) => {
            await new Promise((r) => setTimeout(r, req.params.id === '1' ? 30 : 5));
            throw new Error(`boom-${req.params.id}`);
        });

        client.setupFastifyErrorHandler(app);

        await withFastify(app, async (port) => {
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

    it('skips 3xx/4xx by default, supports shouldHandleError/requestData: false, releases request, and is a no-op without ingestKey', async () => {
        const untouched = Fastify({ logger: false });
        let hooksAdded = 0;
        const origAddHook = untouched.addHook.bind(untouched);
        untouched.addHook = (...args) => { hooksAdded += 1; return origAddHook(...args); };
        Monitorio('api_only').setupFastifyErrorHandler(untouched);
        expect(hooksAdded).to.equal(0);

        const events = collectEvents(2);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = Fastify({ logger: false });

        app.get('/e400', async () => {
            const err = new Error('bad input');
            err.statusCode = 400;
            throw err;
        });
        app.get('/reply400', async (_req, reply) => {
            reply.code(400);
            throw new Error('reply 400');
        });
        app.get('/e503', async () => {
            const err = new Error('service down');
            err.statusCode = 503;
            throw err;
        });
        app.get('/late', async () => {
            setTimeout(() => client.captureMessage('after finish'), 30);
            return 'ok';
        });

        client.setupFastifyErrorHandler(app, { requestData: false });

        await withFastify(app, async (port) => {
            expect((await send(port, { path: '/e400' })).status).to.equal(400);
            expect((await send(port, { path: '/reply400' })).status).to.equal(400);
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

    it('isolates inject() pre-setup hooks, matches Fastify status filtering, and passes (error, request, reply) to shouldHandleError', async () => {
        const events = collectEvents(9);
        const client = Monitorio({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = Fastify({ logger: false });

        app.addHook('onRequest', async (req) => {
            if (req.headers['x-user']) {
                client.setUser({ id: req.headers['x-user'] });
                client.setTag('who', req.headers['x-user']);
            }
        });
        client.setupFastifyErrorHandler(app);

        app.register(async () => {
            client.setTag('boot', 'global');
        });
        app.get('/iso', async (req) => {
            const who = req.headers['x-user'];
            await new Promise((r) => setTimeout(r, who === 'A' ? 30 : 5));
            throw new Error(`inj-${who}`);
        });
        app.get('/s302', async () => { throw Object.assign(new Error('err-302'), { statusCode: 302 }); });
        app.get('/both', async () => { throw Object.assign(new Error('err-both'), { statusCode: 500, status: 404 }); });
        app.get('/str404', async () => { throw Object.assign(new Error('err-str404'), { statusCode: '404' }); });

        await Promise.all([
            app.inject({ url: '/iso', headers: { 'x-user': 'A' } }),
            app.inject({ url: '/iso', headers: { 'x-user': 'B' } }),
        ]);
        await app.inject().get('/iso').headers({ 'x-user': 'C' });
        await Promise.all([
            app.inject({ url: '/iso', headers: { 'x-user': 'D' } }),
            app.inject({ url: '/iso', headers: { 'x-user': 'E' } }),
        ]);
        client.captureMessage('outside-inject');
        expect((await app.inject('/s302')).statusCode).to.equal(500);
        expect((await app.inject('/both')).statusCode).to.equal(500);
        expect((await app.inject('/str404')).statusCode).to.equal(404);

        const filteredApp = Fastify({ logger: false });
        const seenArgs = [];
        client.setupFastifyErrorHandler(filteredApp, {
            shouldHandleError: (error, request, reply) => {
                seenArgs.push({ msg: error.message, url: request && request.url, hasReply: Boolean(reply && typeof reply.code === 'function') });
                return !request.url.startsWith('/ignored');
            },
        });
        filteredApp.get('/ignored/1', async () => { throw new Error('ignored-err'); });
        expect((await filteredApp.inject('/ignored/1')).statusCode).to.equal(500);

        await client.flush();

        const byErr = (msg) => events.find((e) => e.exception && e.exception.values[0].value === msg);
        const outside = events.find((e) => e.message && e.message.formatted === 'outside-inject');
        for (const who of ['A', 'B', 'C', 'D', 'E']) {
            const ev = byErr(`inj-${who}`);
            expect(ev.user).to.deep.equal({ id: who });
            expect(ev.tags).to.deep.equal({ boot: 'global', who });
        }
        expect(outside).to.not.have.property('user');
        expect(outside.tags).to.deep.equal({ boot: 'global' });
        expect(byErr('err-302')).to.exist;
        expect(byErr('err-both')).to.exist;
        expect(byErr('err-str404')).to.be.undefined;
        expect(byErr('ignored-err')).to.be.undefined;
        expect(seenArgs).to.deep.equal([{ msg: 'ignored-err', url: '/ignored/1', hasReply: true }]);
    });
});
