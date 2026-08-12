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
        /**
         * A container's deep link (Milestone 5). It renders the same shell — the view group, the rail
         * and the panes are all still there — and asks it to open this container in the focused pane,
         * which is what a link to a container means once there is more than one pane to open it in.
         *
         * The shell keeps this in step the other way too: activating a tab replaces the URL, so the
         * address bar always names what is in front of you and a reload lands where you left off.
         */
        path: "/c/:id",
        name: "container",
        component: () => import("@/views/ShellView.vue")
    },
    /*
     * `/search` used to be a route here. Searching with filters is not a page any more: it is the
     * start page, which every empty pane and every new tab already shows, so results land beside
     * whatever you were looking at instead of replacing the shell with a view you have to leave.
     */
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
