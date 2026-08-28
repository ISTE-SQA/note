import eslint from "@eslint/js";
import { defineConfig } from "eslint/config";
import prettier from "eslint-plugin-prettier";
import prettierRecommended from "eslint-plugin-prettier/recommended";
import vue from "eslint-plugin-vue";
import globals from "globals";
import tseslint from "typescript-eslint";
import vueParser from "vue-eslint-parser";

/**
 * Ordering matters here: `prettierRecommended` must come LAST, because it pulls in
 * `eslint-config-prettier`, which switches off every stylistic rule the other configs enable. Put it
 * earlier and eslint-plugin-vue's `html-indent` / `max-attributes-per-line` fight prettier, and
 * `--fix` mangles templates.
 */
export default defineConfig(
    {
        ignores: [
            "packages/*/dist/",
            "packages/plugins/*/dist/",
            "packages/client/dist/",
            "packages/ui/src/components/ui/",
            "packages/server/drizzle/",
            // Playwright's traces contain the bundled JavaScript of every page it recorded, so
            // linting them means linting the whole application again — and a run that overlaps with
            // a test run fails outright when a trace resource is deleted underneath it.
            "test-results/",
            "playwright-report/",
            // The packaged desktop app: an entire Electron install and a copy of the client's build,
            // neither of which is source. Linting them means linting Chromium's own JavaScript.
            "packages/desktop/out/",
            "packages/desktop/shell/",
            "dist/",
            "node_modules/"
        ]
    },
    eslint.configs.recommended,
    ...tseslint.configs.recommended,
    ...vue.configs["flat/recommended"],
    {
        files: ["**/*.vue"],
        languageOptions: {
            parser: vueParser,
            globals: globals.browser,
            parserOptions: {
                parser: tseslint.parser,
                extraFileExtensions: [".vue"]
            }
        },
        rules: {
            // Single-word component names are fine; the shell uses them heavily.
            "vue/multi-word-component-names": "off"
        }
    },
    {
        files: ["packages/client/**/*.ts", "packages/client/**/*.vue"],
        languageOptions: { globals: globals.browser }
    },
    {
        files: [
            "packages/server/**/*.ts",
            "packages/protocol/**/*.ts",
            "packages/desktop/**/*.ts",
            "packages/desktop/scripts/**/*.mjs",
            "scripts/**/*.mjs",
            "infra/docker/bootstrap/**/*.mjs",
            "**/*.config.ts"
        ],
        languageOptions: { globals: globals.node }
    },
    {
        /**
         * The desktop app's preload script. It runs in the renderer with the sandbox on, which means
         * it must be CommonJS and may `require` exactly one module — see the comment at the top of
         * the file for why it is hand-written rather than compiled.
         */
        files: ["packages/desktop/preload.cjs"],
        languageOptions: {
            sourceType: "commonjs",
            globals: { ...globals.node, ...globals.browser }
        },
        rules: {
            "@typescript-eslint/no-require-imports": "off"
        }
    },
    {
        plugins: {
            prettier
        },
        rules: {
            "prettier/prettier": "error",
            "no-console": "error",
            "@typescript-eslint/no-explicit-any": "off",
            "@typescript-eslint/no-non-null-assertion": "off",
            "@typescript-eslint/no-namespace": "off",
            "@typescript-eslint/consistent-type-imports": "error",

            "@typescript-eslint/no-unused-vars": [
                "error",
                {
                    argsIgnorePattern: "^_",
                    destructuredArrayIgnorePattern: "^_"
                }
            ],

            "no-async-promise-executor": "off"
        }
    },
    {
        /**
         * The three browser APIs that exist only in a **secure context**, and their replacements.
         *
         * `crypto.randomUUID`, `crypto.subtle` and `navigator.clipboard` are not merely restricted
         * on an origin without a certificate — they are `undefined`, so a call is a synchronous
         * `TypeError` rather than a rejected promise or a denied permission. `crypto.randomUUID` in
         * a class-field initialiser is the worst of them: it throws while the module is evaluating
         * and the application never mounts, on a page whose only symptom is being blank.
         *
         * Development never meets any of this, because `http://localhost` *is* a secure context.
         * A deployment without TLS meets all three at once.
         *
         * This is browser code only. The server and the plugin services are Node, where
         * `crypto.randomUUID` is global and unconditional.
         */
        files: [
            "packages/client/**/*.{ts,vue}",
            "packages/ui/**/*.{ts,vue}",
            "packages/editor-document/**/*.{ts,vue}",
            "packages/editor-model/**/*.{ts,vue}",
            "packages/plugin-api/**/*.{ts,vue}",
            "packages/plugins/*/src/**/*.{ts,vue}"
        ],
        ignores: ["packages/ui/src/lib/ids.ts", "packages/ui/src/lib/sha256.ts", "packages/ui/src/lib/clipboard.ts"],
        rules: {
            "no-restricted-syntax": [
                "error",
                {
                    selector: 'MemberExpression[object.name="crypto"][property.name="randomUUID"]',
                    message: "crypto.randomUUID is secure-context only. Use randomUUID from @note/ui/lib/ids."
                },
                {
                    selector: 'MemberExpression[object.name="crypto"][property.name="subtle"]',
                    message: "crypto.subtle is secure-context only. Use sha256Hex from @note/ui/lib/sha256."
                },
                {
                    selector: 'MemberExpression[object.name="navigator"][property.name="clipboard"]',
                    message:
                        "navigator.clipboard is secure-context only, and undefined rather than denied. Use copyText or readClipboardFlavours from @note/ui/lib/clipboard."
                }
            ]
        }
    },
    {
        // The CLI entry points, the dev runner and the suite's global setup are the places where
        // stdout is the interface — a setup step has no logger and nobody to tell but the terminal.
        // A plugin *service* is a standalone process too: it has no pino, no shell logger and no
        // terminal but its own.
        files: [
            "packages/server/src/cli/**/*.ts",
            "packages/plugins/*/service/**/*.ts",
            "scripts/**/*.mjs",
            "packages/desktop/scripts/**/*.mjs",
            "infra/docker/bootstrap/**/*.mjs",
            "e2e/global-setup.ts"
        ],
        rules: {
            "no-console": "off"
        }
    },
    prettierRecommended
);
