/**
 * The plugins with a backend service, the prefix of that service's environment variables, and the
 * port development gives it. Each port is the `defaultPort` in the plugin's own `service/main.ts`;
 * `packages/server/src/cli/sync-plugins.ts` restates the table for the server, which cannot import a
 * script.
 *
 * A plugin with a service is installed from that service, which serves its bundle (ADR 0233).
 */
export const pluginServices = {
    calendar: { env: "CALENDAR", port: 4317 },
    excalidraw: { env: "DRAWING", port: 4316 },
    hylimo: { env: "HYLIMO", port: 4318 },
    literature: { env: "LITERATURE", port: 4314 },
    mail: { env: "MAIL", port: 4311 },
    mediawiki: { env: "MEDIAWIKI", port: 4313 },
    rocketchat: { env: "ROCKETCHAT", port: 4312 },
    table: { env: "TABLE", port: 4315 }
};

/** Where development serves a plugin's service: its port, or the one `<ENV>_SERVICE_PORT` names. */
export function serviceUrl(name, env = process.env) {
    const service = pluginServices[name];
    return `http://127.0.0.1:${env[`${service.env}_SERVICE_PORT`] ?? service.port}`;
}
