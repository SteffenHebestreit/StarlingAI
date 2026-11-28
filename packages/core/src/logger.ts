import pino from "pino";

const LOGGER_KEY = Symbol.for("starlingai.logger");
type AppLogger = ReturnType<typeof createLogger>;

type GlobalLoggerState = typeof globalThis & {
  [LOGGER_KEY]?: AppLogger;
};

/**
 * Fields no log line carries in the clear, at the top of a log object or one level down (a
 * request's `headers`, a provider's `config`). Values inside free text are the output guardrail's
 * job; these are the fields a call site passes whole by mistake.
 */
const REDACTED_LOG_FIELDS = ["password", "apiKey", "api_key", "token", "accessToken", "refreshToken", "secret", "clientSecret", "authorization", "cookie"];

function createLogger() {
  return pino({
    level: process.env["LOG_LEVEL"] ?? "info",
    redact: {
      paths: REDACTED_LOG_FIELDS.flatMap((field) => [field, `*.${field}`]),
      censor: "[redacted]",
    },
    transport: process.env["NODE_ENV"] !== "production"
      ? { target: "pino-pretty", options: { colorize: true, translateTime: "HH:MM:ss" } }
      : undefined,
  });
}

const globalLoggerState = globalThis as GlobalLoggerState;
const existingLogger = globalLoggerState[LOGGER_KEY];

export const logger = (existingLogger ?? createLogger()) as AppLogger;

if (!globalLoggerState[LOGGER_KEY]) {
  globalLoggerState[LOGGER_KEY] = logger;
}

export function childLogger(name: string, meta?: Record<string, unknown>) {
  return logger.child({ name, ...meta });
}
