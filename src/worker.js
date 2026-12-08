#!/usr/bin/env node
// Rates finished games automatically: consumes game.completed, analyses the replay, applies the MMR
// change once per (game, player) and drops the gameserver profile cache so the new MMR is visible.
const amqp = require('amqplib');
const http = require('node:http');
const {createClient} = require('redis');
const {analyzeReplay} = require('./analyze');
const {connect, CREATE_ANALYTICS_TABLE, loadReplay, saveAnalysis} = require('./store');
const logger = require('./logger');

const env = process.env;
const rabbitConfig = {
    host: env.RABBITMQ_HOST || 'localhost',
    port: Number(env.RABBITMQ_PORT || 5672),
    user: env.RABBITMQ_USER || 'bmatch',
    pass: env.RABBITMQ_PASSWORD || 'newpassword'
};
const redisConfig = {url: `redis://${env.REDIS_HOST || 'localhost'}:${env.REDIS_PORT || 6379}/`};

const EXCHANGE = 'game_events';
const QUEUE = 'analytics_game_completed';
const DLQ = `${QUEUE}.dlq`;

let stopping = false;

async function start() {
    const pool = connect();
    await pool.query(CREATE_ANALYTICS_TABLE);

    const redis = createClient({url: redisConfig.url});
    redis.on('error', error => logger.error({err: error}, 'Redis error'));
    await redis.connect();

    const connection = await amqp.connect(
        `amqp://${rabbitConfig.user}:${rabbitConfig.pass}@${rabbitConfig.host}:${rabbitConfig.port}`);
    const channel = await connection.createChannel();
    await channel.assertExchange(EXCHANGE, 'topic', {durable: true});
    await channel.assertQueue(DLQ, {durable: true});
    await channel.assertQueue(QUEUE, {
        durable: true,
        // A message that fails on its retry is parked here instead of being dropped.
        arguments: {'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': DLQ}
    });
    await channel.bindQueue(QUEUE, EXCHANGE, 'game.completed');
    await channel.prefetch(1);

    logger.info({queue: QUEUE}, 'Waiting for finished games');

    await channel.consume(QUEUE, async message => {
        if (!message) return;
        let gameUUID;
        try {
            ({gameUUID} = JSON.parse(message.content.toString()));
            const replay = await loadReplay(pool, gameUUID);
            if (!replay) {
                logger.warn({gameUUID}, 'No replay, skipped');
                return channel.ack(message);
            }

            const analysis = analyzeReplay(replay);
            const saved = await saveAnalysis(pool, analysis, {apply: true});
            // Both caches hold the old MMR: gameserver (1 h) and gateway profile (1 h).
            for (const player of analysis.players) {
                await redis.del(`gameserver:user:${player.id}`);
                await redis.del(`user_profile:${player.id}`);
            }
            logger.info({
                gameUUID,
                players: analysis.players.length,
                stored: saved.map(row => `${row.id}:${row.status}`)
            }, 'Game rated');
            channel.ack(message);
        } catch (error) {
            logger.error({err: error, gameUUID}, 'Rating failed');
            // One retry for transient failures, then the dead-letter queue keeps it for a manual replay.
            channel.nack(message, false, !message.fields.redelivered);
        }
    });

    const health = http.createServer((request, response) => {
        if (request.url !== '/health') {
            response.writeHead(404).end();
            return;
        }
        response.writeHead(200, {'Content-Type': 'text/plain'}).end('ok');
    });
    health.listen(Number(env.WORKER_HEALTH_PORT || 9101), '0.0.0.0');

    const shutdown = async signal => {
        if (stopping) return;
        stopping = true;
        logger.info({signal}, 'Shutting down');
        try {
            health.close();
            await channel.close();
            await connection.close();
            await redis.quit();
        } finally {
            await pool.end();
        }
        process.exit(0);
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}

start().catch(error => {
    logger.error({err: error}, 'Failed to start');
    process.exit(1);
});
