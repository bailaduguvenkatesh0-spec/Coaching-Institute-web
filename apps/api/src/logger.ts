import pino from 'pino';
import { config } from './config.js';

export const logger = pino({
  level: config.env === 'test' ? 'silent' : 'info',
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-n8n-secret"]',
      'req.headers["x-shared-secret"]',
      '*.password',
      '*.passwordHash',
      '*.token',
      '*.jwtSecret',
      '*.cookieSecret',
      '*.databaseUrl',
      'password',
      'passwordHash',
      'token',
    ],
    censor: '[REDACTED]',
  },
  formatters: {
    level: (label) => ({ level: label.toUpperCase() }),
  },
});
