import { prisma } from './configs/db';
import { workerLoop } from './utils/worker';

// Cinq consommateurs indépendants partagent la file PostgreSQL.
// FOR UPDATE SKIP LOCKED garantit que deux consommateurs ne prennent pas
// simultanément la même analyse.
const WORKER_COUNT = 5;

async function main(): Promise<void> {
    const shutdown = new AbortController();
    const stopWorkers = (signalName: string): void => {
        console.info(`[worker] received ${signalName}; finishing active work before stopping`);
        shutdown.abort();
    };

    process.once('SIGINT', () => stopWorkers('SIGINT'));
    process.once('SIGTERM', () => stopWorkers('SIGTERM'));

    console.info(`[worker] starting ${WORKER_COUNT} workers`);
    await Promise.all(
        Array.from(
            { length: WORKER_COUNT },
            (_, index) => workerLoop(index + 1, shutdown.signal),
        ),
    );
}

void main()
    .catch((error: unknown) => {
        console.error('[worker] fatal error', error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await prisma.$disconnect();
        console.info('[worker] database connection closed');
    });
