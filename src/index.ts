import { startMaintenance } from './core/server/maintenance';
import { checkSchema } from './storage/mysql';
import { checkAuthConfiguration } from './core/auth/session';
import { initializeBot } from './core/bot/bot';
import { startServer } from './core/server/server';
import { logger } from './core/logger/logger';
import { startReminderScheduler } from './features/reminders/reminderScheduler';
import { startActivityNotificationWorker } from './features/activities/activityNotificationWorker';

// Global error handlers to prevent process exit on unhandled rejections
process.on('unhandledRejection', (reason: any, promise) => {
    logger.error(`[FATAL] Unhandled Rejection at: ${promise}, reason: ${reason?.stack || reason}`);
});

process.on('uncaughtException', (error) => {
    logger.error(`[FATAL] Uncaught Exception: ${error.stack || error}`);
    // Optional: Allow some time for logging before exiting if it's truly critical
    // but for Telegram bot, we usually want to try and stay alive.
});

async function main() {
    try {
        checkAuthConfiguration();
        await checkSchema();

        await startServer();
        initializeBot();

        // Start Periodic Tasks
        startReminderScheduler();
        startActivityNotificationWorker();
        startMaintenance();

    } catch (error: any) {
        logger.error("Failed to start HVN: " + (error.code ?? error.message));
        process.exitCode = 1;
    }
}

main();
