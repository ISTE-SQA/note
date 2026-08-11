import type { preHandlerHookHandler } from "fastify";
import type { AuthPrincipal } from "./auth/principal.js";
import type { AuthService } from "./auth/service.js";
import type { Config } from "./config.js";
import type { AclService } from "./containers/acl.js";
import type { ContainerService } from "./containers/service.js";
import type { CrdtService } from "./crdt/service.js";
import type { Database } from "./db/index.js";

declare module "fastify" {
    interface FastifyInstance {
        config: Config;
        db: Database;
        authService: AuthService;
        aclService: AclService;
        crdtService: CrdtService;
        containerService: ContainerService;
        /** preHandler: rejects with 401 unless a valid access token is present. */
        requireUser: preHandlerHookHandler;
        /** preHandler: `requireUser` plus an admin role check. */
        requireAdmin: preHandlerHookHandler;
    }

    interface FastifyRequest {
        /** Populated by `requireUser` / `requireAdmin`. Undefined on unauthenticated routes. */
        principal?: AuthPrincipal;
    }
}
