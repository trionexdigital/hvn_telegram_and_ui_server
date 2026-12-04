import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { env } from '../../config/env';
import { logger } from '../logger/logger';
import { authRouter } from './authRoutes';
import { recordsRouter } from './recordsRoutes';
import { postpaidBillingRouter } from '../../features/postpaid/billingRoutes';
import { UserError } from '../../features/users/userService';

export function createServer() {
    const app = express();
    const webOrigins = [process.env.HVN_WEB_ORIGIN];
    if (process.env.NODE_ENV !== 'production' && process.env.npm_lifecycle_event === 'dev') {
        webOrigins.push('http://localhost:9002');
    }
    app.disable('x-powered-by');
    app.use(helmet());
    app.get('/health', (_req, res) => res.json({ status: 'ok', uptime: Math.floor(process.uptime()) }));

    app.use('/api', (req, res, next) => {
        res.setHeader('Cache-Control', 'private, no-store');
        const origin = req.headers.origin;
        if (req.method !== 'GET' && (!origin || !webOrigins.includes(origin))) {
            return res.status(403).json({ error: 'This request must come from the HVN app.' });
        }
        next();
    });
    app.use('/api/auth/login', rateLimit({
        windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false,
        message: { error: 'Too many login attempts. Try again shortly.' },
    }));
    app.use(express.json({ limit: '16mb' }));
    app.use(authRouter(), recordsRouter(), postpaidBillingRouter());
    app.use((error: Error & { status?: number; code?: string }, _req: Request, res: Response, _next: NextFunction) => {
        if (error instanceof UserError) return res.status(error.status).json({ error: error.message });
        if (error.status === 400 || error.status === 413) return res.status(error.status).json({ error: 'Invalid request body.' });
        logger.error(`HVN API error: ${error.code ?? error.name}`);
        return res.status(500).json({ error: 'The operation could not be completed. Try again.' });
    });
    return app;
}

export async function startServer() {
    const origin = process.env.HVN_WEB_ORIGIN;
    if (!origin || new URL(origin).origin !== origin || !origin.startsWith('https://')) {
        throw new Error('Set HVN_WEB_ORIGIN to the public HTTPS origin.');
    }
    const app = createServer();
    await new Promise<void>((resolve, reject) => {
        const server = app.listen(Number(env.PORT), process.env.HVN_BIND_ADDRESS ?? '127.0.0.1');
        server.once('error', reject);
        server.once('listening', () => {
            logger.info(`HVN backend listening on port ${env.PORT}.`);
            resolve();
        });
    });
    return app;
}
