import Monitorio from '../../lib/monitorio.js';

// nodejs_compat puts the Worker's variables and secrets in process.env.
const monitorio = Monitorio();

export default {
    scheduled: monitorio.wrap(async function nightlySync(controller) {
        if (controller.cron === '0 0 * * *') throw new Error('sync failed');
        monitorio.captureMessage('sync is slow', { level: 'warning' });
        return 'synced';
    }),
};
