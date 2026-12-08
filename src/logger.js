const pino = require('pino');

// JSON lines to stdout; the CLI keeps its human-readable output on console.log.
module.exports = pino({
    level: process.env.LOG_LEVEL || 'info',
    base: {service: 'analytics-worker'}
});
