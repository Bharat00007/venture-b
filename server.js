const http = require('http');
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');
require('dotenv').config();

const pool = require('./db');
const { validateEnv } = require('./utilities/envConfig');
const { runMigrations } = require('./migrations/runner');

const healthRoutes = require('./routes/healthRoutes');
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/userRoutes');
const profileRoutes = require('./routes/profile');
const posts = require('./routes/postRoutes');
const comments = require('./routes/commentRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const avatarRoutes = require('./routes/avatar');
const communityRoutes = require('./routes/communityRoutes');
const communityAssetsUploadRoute = require('./routes/communityAssets');
const contactRoutes = require('./routes/contactRoutes');
const adminRoutes = require('./routes/adminRoutes');
const { redisClient, connectRedis } = require('./redis/redisClient');
const { createSubscriber } = require('./redis/pubsub');
const { setupChatHandlers } = require('./socket/chatHandler');
const { CHAT_EVENTS_CHANNEL, communityKey, dispatchChatEvent } = require('./socket/chatEvents');
const { startChatroomCleanup } = require('./jobs/chatroomCleanup');
const { waitForDatabase } = require('./utilities/waitForDatabase');
const { Server } = require('socket.io');

const allowedOrigins = [
    'http://localhost:8080',
    'http://127.0.0.1:8080',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'https://venture-f.vercel.app',
  'https://venture-f.pages.dev',
    ...(process.env.FRONTEND_URL || '')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
];
const allowedOriginSet = new Set(allowedOrigins);

const corsOrigin = (origin, callback) => {
    if (!origin || allowedOriginSet.has(origin)) {
        callback(null, true);
        return;
    }
    callback(null, false);
};

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});

// Configure Express trust proxy for Render / Cloudflare / reverse-proxy deployments
// without trusting arbitrary public forwarding headers
const rawTrustProxy = process.env.TRUST_PROXY;
const isRenderRuntime = process.env.RENDER === 'true' || Boolean(process.env.RENDER_SERVICE_ID);
let trustProxyConfig =
    process.env.NODE_ENV === 'production' || isRenderRuntime
        ? 'loopback, linklocal, uniquelocal, 100.64.0.0/10'
        : 'loopback';
if (rawTrustProxy !== undefined && rawTrustProxy !== '') {
    if (rawTrustProxy === 'true') trustProxyConfig = 'loopback, linklocal, uniquelocal, 100.64.0.0/10';
    else if (rawTrustProxy === 'false') trustProxyConfig = false;
    else if (!Number.isNaN(Number(rawTrustProxy))) trustProxyConfig = Number(rawTrustProxy);
    else trustProxyConfig = rawTrustProxy;
}
app.set('trust proxy', trustProxyConfig);

const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: corsOrigin, methods: ['GET', 'POST'], credentials: true },
    maxHttpBufferSize: 10 * 1024 * 1024,
});

// Initialize socket manager for direct notifications
const { init: initSocketManager } = require('./socket/socketManager');
initSocketManager(io);

const subscriber = createSubscriber();
subscriber.on('error', (err) => console.error('Redis Subscriber Error', err));

// --- Socket.IO chat handlers ---
setupChatHandlers(io);

app.use(cors({
    origin: corsOrigin,
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 7200, // without it browsers repeat the preflight request every few seconds
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(morgan('dev'));
app.use(cookieParser());

// Answers belong to one account: neither shared caches nor the disk of a shared computer may keep them
app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
});

// Health & Observability routes
app.use('/api/health', healthRoutes);

// Core API routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/profile', profileRoutes);
app.use('/api/posts', posts);
app.use('/api/comments', comments);
app.use('/api/notifications', notificationRoutes);
app.use('/api/avatars', avatarRoutes);
app.use('/api/communities', communityRoutes);
app.use('/api/community-assets', communityAssetsUploadRoute);
app.use('/api/contact', contactRoutes);
app.use('/api/admin', adminRoutes);

// Catch unhandled routes
app.use((req, res, next) => {
    res.status(404).json({ error: 'Not Found' });
});

// Catch all internal errors (and malformed JSON payloads)
app.use((err, req, res, next) => {
    if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
        return res.status(400).json({
            success: false,
            message: 'Malformed JSON request body',
            error: { code: 'INVALID_JSON' },
        });
    }
    // Rejected uploads and other client mistakes are not server errors
    if (err.name === 'MulterError') {
        const tooLarge = err.code === 'LIMIT_FILE_SIZE';
        return res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? 'The file is too large (at most 5 MB).' : 'Invalid upload.' });
    }
    if (err.status >= 400 && err.status < 500) {
        return res.status(err.status).json({ error: err.expose === false ? 'Invalid request' : err.message });
    }
    console.error('🔥 Uncaught Server Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
});

/**
 * Backward compatibility wrapper for schema initialization.
 * Delegates to the tracked, advisory-locked migration runner.
 */
const createTables = async () => {
    return runMigrations({ silent: false });
};

const startServer = async () => {
    try {
        // 1. Validate environment configuration
        validateEnv();

        // 2. Connect Redis clients
        await connectRedis();
        await subscriber.connect();

        // 3. Setup Redis Pub/Sub channels
        await subscriber.subscribe(CHAT_EVENTS_CHANNEL, (message) => {
            try {
                dispatchChatEvent(JSON.parse(message));
            } catch (err) {
                console.error('Error handling chat event', err);
            }
        });

        await subscriber.pSubscribe('presence:community:*', (message, channel) => {
            try {
                const match = channel.match(/^presence:community:(.+)$/);
                if (!match) return;
                const communityId = match[1];
                const payload = JSON.parse(message);
                io.to(communityKey(communityId)).emit('userStatus', { userId: payload.userId, status: payload.status });
            } catch (err) {
                console.error('Error handling presence message', err);
            }
        });

        // 4. Database readiness / migrations
        await waitForDatabase();
        pool.monitor.startLogging();
        const isDevelopment = process.env.NODE_ENV !== 'production';
        if (isDevelopment && pool.isRemote) {
            console.warn('⚠️  This development server uses a REMOTE database, maybe the one of the live website. '
                + 'What you change here changes it there. Use a database of its own, see backend/.env.example.');
        }
        // A developer's computer changes the schema of its own database only, unless told otherwise
        if (process.env.AUTO_RUN_MIGRATIONS === 'true' || (isDevelopment && !pool.isRemote)) {
            await runMigrations({ silent: false });
        } else {
            console.log('✓ Database connection verified. Migrations are not run automatically here (npm run db:migrate).');
        }

        // 5. Archive and purge deleted chat rooms in the background
        startChatroomCleanup();

        // 6. Start HTTP server
        const PORT = process.env.PORT || 5000;
        server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
    } catch (err) {
        console.error('Server failed to start:', err);
        process.exit(1);
    }
};

const SHUTDOWN_TIMEOUT_MS = 10 * 1000;
let shuttingDown = false;

/** Finishes what is running, then closes every connection, so that none stays behind on the database. */
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received, shutting down`);
    setTimeout(() => {
        console.error('Shutdown took too long, stopping now');
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();

    // No new connections. Resolves once the running requests are answered, which io.close() does not wait for.
    const requestsDone = new Promise((resolve) => { server.close(resolve); });
    await io.close();
    await requestsDone;
    await pool.end(); // waits for connections that are in use
    await Promise.allSettled([subscriber, redisClient].filter((client) => client.isOpen).map((client) => client.close()));
    console.log('Shutdown complete');
    process.exit(0);
}

if (require.main === module) {
    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.on(signal, () => shutdown(signal).catch((err) => {
            console.error('Shutdown failed:', err);
            process.exit(1);
        }));
    }
    startServer();
}

module.exports = { app, server, startServer, createTables };
