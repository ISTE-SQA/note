import { pino, type Logger } from "pino";
import type { Config } from "./config.js";

/**
 * The render service's own pino instance. The server gets its logger from Fastify; this process has
 * no Fastify, so it builds the equivalent — same levels, same pretty-printing in development, and the
 * same refusal to let a credential reach the output. Every render token that passes through here is
 * live for someone's container until it expires.
 */
export function createLogger(config: Config): Logger {
    return pino({
        level: config.LOG_LEVEL,
        redact: { paths: ["token", "*.token"], censor: "[redacted]" },
        transport:
            config.NODE_ENV === "development"
                ? {
                      target: "pino-pretty",
                      options: { colorize: true, translateTime: "HH:MM:ss.l", ignore: "pid,hostname" }
                  }
                : undefined
    });
}

/**
 * A job's URL with its render token removed, for logging. Redaction by key cannot help here: the
 * token is inside the string, and a URL in a log line is otherwise the most useful thing about a
 * failed render.
 */
export function safeUrl(url: string): string {
    try {
        const parsed = new URL(url);
        if (parsed.searchParams.has("token")) {
            parsed.searchParams.set("token", "redacted");
        }
        return parsed.toString();
    } catch {
        return "(unparseable url)";
    }
}

export type { Logger };
