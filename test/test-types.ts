// TypeScript verification test file
// This file tests that the type definitions work correctly
// Run: npm run typecheck

import Monitorio from '../index';
import monitorioCjs = require('../index');

// Test: Initialize Monitorio (both ESM default import and CJS import=)
const monitorio = Monitorio('api_key_123');
const monitorioWithConfig = monitorioCjs('api_key_123', {
    apiVersion: '2020-10-01',
    environment: 'staging',
    timeout: 5000,
    ingestKey: 'ing_abc123',
    ingestUrl: 'https://eu.ingest.monitor.io',
    ingestTimeout: 3000,
    release: '2.7.0',
    captureExceptions: true,
});
const monitorioIngestKeyOnly = Monitorio({
    ingestKey: 'ing_abc123',
    environment: 'production',
    release: '2.7.0',
    maxBreadcrumbs: 50,
    breadcrumbs: { console: true, http: false },
    beforeBreadcrumb: (crumb) => (crumb.category === 'console' ? null : crumb),
    captureUncaughtExceptions: true,
    captureUnhandledRejections: true,
    shutdownTimeout: 1500,
    attachStacktrace: true,
    beforeSend: async (event, hint) => {
        void hint.originalException;
        void hint.event_id;
        return event;
    },
    ignoreErrors: ['ResizeObserver', /^ECONNRESET/],
    dedupe: true,
    sendDefaultPii: false,
});
const monitorioUndefinedKey = Monitorio(undefined, {
    ingestKey: 'ing_abc123',
});

// Test: Monitor creation
const monitor = new monitorio.Monitor('test-monitor');

// Test: Ping with various params
monitor.ping();
monitor.ping('string message');
monitor.ping({
    state: 'run',
    message: 'test',
    metrics: {
        duration: 100,
        count: 50,
        error_count: 2
    },
    series: 'abc123',
    host: 'server-1',
    env: 'production'
});

// Test: Monitor State enum
monitor.ping({ state: monitorio.Monitor.State.RUN });
monitor.ping({ state: monitorio.Monitor.State.COMPLETE });
monitor.ping({ state: monitorio.Monitor.State.FAIL });
monitor.ping({ state: monitorio.Monitor.State.OK });

// Test: Monitor methods
(async () => {
    await monitor.pause(24);
    await monitor.unpause();
    await monitor.ok();
    await monitor.ok({ message: 'all good' });
    await monitor.delete();
    await monitor.loadData();
})();

// Test: Monitor.put including type: 'error'
(async () => {
    const singleMonitor = await monitorio.Monitor.put({
        type: 'job',
        key: 'test-job',
        schedule: '0 0 * * *',
        assertions: ['metric.duration < 5 min'],
        notify: ['devops-alerts']
    });

    const monitors = await monitorio.Monitor.put([
        {
            type: 'check',
            key: 'homepage-check',
            request: {
                url: 'https://example.com',
                regions: ['us-east-1']
            }
        },
        {
            type: 'heartbeat',
            key: 'deployment-heartbeat'
        },
        {
            type: 'error',
            key: 'billing-errors',
            error: {
                apps: ['app_0123456789abcdef'],
                level: ['error', 'fatal'],
                handled: false,
                type: 'Billing*',
                message: ['*timeout*']
            },
            assertions: ['error.new = 0', 'error.group_count < 25 over 5 minutes'],
            notify: ['devops-alerts']
        }
    ]);

    await monitorio.Monitor.put({ type: 'job', key: 'test' }, {
        rollback: true,
        format: monitorio.Monitor.requestType.YAML
    });

    void singleMonitor;
    void monitors;
})();

// Test: Event class
const event = new monitorio.Event('event-monitor');
const eventWithOptions = new monitorio.Event('event-monitor', {
    intervalSeconds: 120
});

event.tick();
event.tick(5);
event.error();
(async () => {
    await event.stop();
    await event.fail();
    await event.fail('error message');
})();
void eventWithOptions;

// Test: wrap function (with and without options)
const wrappedFunction = monitorio.wrap('my-job', async () => {
    return 'result';
});
const wrappedSync = monitorio.wrap('my-sync-job', (n: number) => n * 2, {
    captureExceptions: false,
    rethrow: true,
});
const wrappedNoRethrow = monitorio.wrap('my-quiet-job', (n: number) => n * 2, { rethrow: false });
(async () => {
    const result: string = await wrappedFunction();
    const doubled: number = await wrappedSync(21);
    const maybeDoubled: number | undefined = await wrappedNoRethrow(21);
    // @ts-expect-error a wrapper with rethrow: false resolves with undefined when the function fails
    const alwaysDoubled: number = await wrappedNoRethrow(21);
    void result;
    void doubled;
    void maybeDoubled;
    void alwaysDoubled;
})();

// Test: Scope API
monitorioWithConfig.setUser({ id: 'u_1', email: 'a@example.com' });
monitorioWithConfig.setUser(null);
monitorioWithConfig.setTag('region', 'us-east-1');
monitorioWithConfig.setTags({ retry: 2, dryRun: false });
monitorioWithConfig.setContext('order', { id: 42 });
monitorioWithConfig.setContext('order', null);
monitorioWithConfig.setExtra('batch', 7);
monitorioWithConfig.setExtras({ attempt: 1 });
monitorioWithConfig.addBreadcrumb({ category: 'auth', message: 'signed in', level: 'info', data: { method: 'oauth' } });
const scopedSync: number = monitorioWithConfig.withScope((scope) => {
    scope.setTag('scoped', 'yes');
    return 42;
});
const scopedAsync: Promise<string> = monitorioWithConfig.withScope(async (scope) => {
    scope.setUser({ id: 'u_2' });
    return 'done';
});
void scopedSync;
void scopedAsync;

// Test: Error tracking capture & flush
const capturedErrId: string | null = monitorioWithConfig.captureException(new Error('boom'), {
    monitor: 'import-orders',
    series: 'run-1',
    level: 'error',
    tags: { region: 'us-east-1', retry: 2 },
    extra: { batch: 42 },
    fingerprint: ['import-orders', 'timeout'],
    user: { id: 'u_9' },
    contexts: { checkout: { cartSize: 3 } },
});
const capturedMsgId: string | null = monitorioWithConfig.captureMessage('Disk 90% full', {
    level: 'warning',
    tags: { host: 'worker-1' },
    extra: { mount: '/var' },
    fingerprint: 'disk-space-warning',
});
const monErrId: string | null = monitor.captureException(new Error('bound'));
const monMsgId: string | null = monitor.captureMessage('bound message', { level: 'info' });
void capturedErrId;
void capturedMsgId;
void monErrId;
void monMsgId;

(async () => {
    const drained: boolean = await monitorioWithConfig.flush(1500);
    void drained;
})();

// Test: Express error handler setup
const expressLikeApp = {
    use: (..._args: any[]) => expressLikeApp,
    handle: (_req: any, _res: any, _next?: any) => {},
};
monitorioWithConfig.setupExpressErrorHandler(expressLikeApp);
monitorioWithConfig.setupExpressErrorHandler(expressLikeApp, { requestData: false });
const monitorioWithPii = Monitorio('api-key', { ingestKey: 'ingest-key', sendDefaultPii: true });
monitorioWithPii.setupExpressErrorHandler(expressLikeApp, { requestData: { ip: false } });
monitorioWithConfig.setupExpressErrorHandler(expressLikeApp, {
    shouldHandleError: (err) => !err?.status || err.status >= 500,
    requestData: {
        headers: true,
        cookies: true,
        query: true,
        body: true,
        ip: false,
    },
});

// Test: Fastify, Koa, and Hono error handler setup
const fastifyLikeApp = { addHook: (..._args: any[]) => fastifyLikeApp };
monitorioWithConfig.setupFastifyErrorHandler(fastifyLikeApp);
monitorioWithConfig.setupFastifyErrorHandler(fastifyLikeApp, {
    shouldHandleError: (err, req, reply) => !req?.url?.startsWith('/ignored') && !err?.statusCode && (!reply || reply.statusCode >= 500),
    requestData: { headers: true, cookies: false, query: true, body: true, ip: false },
});
monitorioWithConfig.setupFastifyErrorHandler(fastifyLikeApp, { requestData: false });

const koaLikeApp = { on: (..._args: any[]) => koaLikeApp, use: (..._args: any[]) => koaLikeApp };
monitorioWithConfig.setupKoaErrorHandler(koaLikeApp);
monitorioWithConfig.setupKoaErrorHandler(koaLikeApp, {
    shouldHandleError: (err, ctx) => (!ctx || ctx.path !== '/ignored') && (!err?.status || err.status >= 500),
    requestData: { headers: true, cookies: true, query: true, body: true, ip: true },
});
monitorioWithConfig.setupKoaErrorHandler(koaLikeApp, { requestData: false });

const honoLikeApp = { onError: (..._args: any[]) => honoLikeApp, use: (..._args: any[]) => honoLikeApp };
monitorioWithConfig.setupHonoErrorHandler(honoLikeApp);
monitorioWithConfig.setupHonoErrorHandler(honoLikeApp, {
    shouldHandleError: (err, c) => (!c || c.req?.path !== '/ignored') && (!err?.status || err.status >= 500),
    requestData: { headers: true, cookies: false, query: true, body: false, ip: false },
});
monitorioWithConfig.setupHonoErrorHandler(honoLikeApp, { requestData: false });

// Test: ErrorApp & ErrorGroup REST API
(async () => {
    const app: Monitorio.ErrorApp = await monitorio.ErrorApp.create({ name: 'Billing API' });
    const ingestKey: string | undefined = app.ingest_key;
    const ingestUrl: string | undefined = app.ingest_url;
    const apps: Monitorio.ErrorApp[] = await monitorio.ErrorApp.list({ page: 1, pageSize: 50, autoPaginate: true });
    const existingApp = new monitorio.ErrorApp(app.key);
    await existingApp.loadData();
    await existingApp.update({ name: 'Payments API' });
    await existingApp.rotateKey();
    const deleted: boolean = await existingApp.delete();

    const groups: Monitorio.ErrorGroup[] = await monitorio.ErrorGroup.list({
        app: app.key,
        env: 'production',
        status: 'open',
        level: 'error',
        start: '2026-01-01T00:00:00Z',
        end: '2026-01-02T00:00:00Z',
        q: 'Timeout',
        orderBy: 'last_seen',
        page: 1,
        pageSize: 25,
        autoPaginate: false,
    });
    const group = new monitorio.ErrorGroup('err_0123456789abcdef');
    await group.loadData();
    await group.update({ status: 'resolved', env: 'production' });
    const eventsResp = await group.events({ env: 'production', app: app.key, limit: 25 });
    const singleEvent = await group.event(eventsResp.data[0].event_id);

    void ingestKey;
    void ingestUrl;
    void apps;
    void deleted;
    void groups;
    void singleEvent;
})();

// Test: Config methods
(async () => {
    await monitorio.readConfig({ path: './monitorio.yaml' });
    await monitorio.readConfig({ path: './monitorio.yaml', output: true });
    await monitorio.validateConfig({ path: './monitorio.yaml' });
    await monitorio.applyConfig({ path: './monitorio.yaml' });
    await monitorio.applyConfig({ path: './monitorio.yaml', rollback: true });
    await monitorio.generateConfig({ path: './monitorio.yaml' });
    await monitorio.generateConfig({ path: './monitorio.yaml', group: 'production' });
})();

// Test: newSeries
const series: string = monitorio.newSeries();
void series;

// Test: wraps
const nodeCron = require('node-cron');
monitorio.wraps(nodeCron);
if (monitorio.schedule) {
    monitorio.schedule('job-key', '*/5 * * * *', () => {
        console.log('job running');
    });
}

// Test: wraps returns the library with its own types
const typedCron: { schedule(expression: string, task: () => void, options?: { name?: string }): { stop(): void } } = {
    schedule: () => ({ stop: () => {} }),
};
const monitoredCron = monitorio.wraps(typedCron);
monitoredCron.schedule('*/5 * * * *', function sendInvoices() {}, { name: 'send-invoices' }).stop();

// Test: wrap takes the monitor key from the function
const wrappedByName = monitorio.wrap(async function nightlySync(n: number) { return n * 2; });
const wrappedByOption = monitorio.wrap((n: number) => n * 2, { name: 'nightly-sync', rethrow: false });
(async () => {
    const doubledByName: number = await wrappedByName(21);
    const maybeDoubledByOption: number | undefined = await wrappedByOption(21);
    void doubledByName;
    void maybeDoubledByOption;
})();

// Test: Error classes should be accessible
const error1: Monitorio.MonitorNotCreated = new Monitorio.MonitorNotCreated('test');
const error2: Monitorio.ConfigError = new Monitorio.ConfigError('test');
const error3: Monitorio.InvalidMonitor = new Monitorio.InvalidMonitor('test');
const error4: Monitorio.ErrorAppNotFound = new Monitorio.ErrorAppNotFound('test');
const error5: Monitorio.ErrorGroupNotFound = new Monitorio.ErrorGroupNotFound('test');
void error1;
void error2;
void error3;
void error4;
void error5;

console.log('✓ TypeScript compilation successful - all types are valid!');
