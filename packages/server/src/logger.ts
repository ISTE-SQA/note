import type { FastifyBaseLogger, FastifyServerOptions } from "fastify";
import type { Config } from "./config.js";

/**
 * Logging is pino via Fastify. In development it goes through pino-pretty; in production it stays
 * newline-delimited JSON so a collector can read it. Redaction is not optional — an access token or a
 * cookie in the log is a credential leak with a long tail.
 */
export function loggerOptions(config: Config): FastifyServerOptions["logger"] {
    return {
        level: config.LOG_LEVEL,
        redact: {
            paths: [
                "req.headers.authorization",
                "req.headers.cookie",
                "res.headers['set-cookie']",
                "*.password",
                "*.accessToken",
                "*.refreshToken",
                "*.totpSecret"
            ],
            censor: "[redacted]"
        },
        transport:
            config.NODE_ENV === "development"
                ? {
                      target: "pino-pretty",
                      options: {
                          colorize: true,
                          translateTime: "HH:MM:ss.l",
                          ignore: "pid,hostname"
                      }
                  }
                : undefined,
        serializers: {
            req(request: { method: string; url: string; id: string }) {
                return { method: request.method, url: request.url, id: request.id };
            }
        }
    };
}

export type Logger = FastifyBaseLogger;
