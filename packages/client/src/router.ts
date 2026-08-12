import { authStatus, restoreSession } from "@/state/auth";
import { createRouter, createWebHistory, type RouteRecordRaw } from "vue-router";

/**
 * Routing exists from Milestone 0 because container deep links are a spec requirement: a container
 * has a URL, and that URL has to survive a reload and a paste into a chat window. The shell owns
 * everything under `/`; the auth views are the only routes outside it.
 */
const routes: RouteRecordRaw[] = [
    {
        path: "/login",
        name: "login",
        component: () => import("@/views/LoginView.vue"),
        meta: { public: true }
    },
    {
        path: "/invite/:token",
        name: "invite",
        component: () => import("@/views/InviteView.vue"),
        meta: { public: true }
    },
    {
        path: "/",
        name: "shell",
        component: () => import("@/views/ShellView.vue")
    },
    {
        path: "/search",
        name: "search",
        component: () => import("@/views/SearchView.vue")
    },
    {
        /**
         * What the render service points its headless browser at (D13, ADR 0006): one container, its
         * exportable projection, no shell around it. `public` because the session comes from the
         * `token` query parameter rather than from a refresh cookie — that browser has none.
         */
        path: "/export/:id",
        name: "export",
        component: () => import("@/views/ExportView.vue"),
        meta: { public: true }
    },
    {
        // Container routes land here in Milestone 1; until then anything unknown goes to the shell.
        path: "/:pathMatch(.*)*",
        redirect: { name: "shell" }
    }
];

export const router = createRouter({
    history: createWebHistory(),
    routes
});

router.beforeEach(async (to) => {
    // One refresh attempt for the whole app lifetime; `restoreSession` de-duplicates internally.
    await restoreSession();

    const isPublic = to.meta.public === true;
    if (!isPublic && authStatus.value !== "authenticated") {
        return { name: "login", query: to.fullPath === "/" ? {} : { redirect: to.fullPath } };
    }
    if (isPublic && to.name === "login" && authStatus.value === "authenticated") {
        return { name: "shell" };
    }
    return true;
});
