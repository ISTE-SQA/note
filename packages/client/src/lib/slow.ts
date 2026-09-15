import { getCurrentScope, onScopeDispose, ref, watch, type Ref } from "vue";

/**
 * How long something may take before the shell says it is taking time.
 *
 * Below this a spinner or a placeholder is a flash — one frame of "something is happening" in front of
 * the answer — and a flash reads as a fault. Above it, the wait is long enough to notice and saying so
 * is the honest thing to draw.
 */
export const slowAfterMs = 200;

/**
 * Whether `source` has been true for longer than {@link slowAfterMs}.
 *
 * False again the moment `source` is. The timer and the watcher belong to the calling scope — call it in
 * `setup()` — and are released with it.
 */
export function slowWhile(source: () => boolean, afterMs = slowAfterMs): Readonly<Ref<boolean>> {
    const slow = ref(false);
    let timer: ReturnType<typeof setTimeout> | undefined;

    const stop = watch(
        source,
        (busy) => {
            clearTimeout(timer);
            timer = undefined;
            slow.value = false;
            if (busy) {
                timer = setTimeout(() => {
                    slow.value = true;
                }, afterMs);
            }
        },
        { immediate: true }
    );

    if (getCurrentScope()) {
        onScopeDispose(() => {
            stop();
            clearTimeout(timer);
        });
    }
    return slow;
}
