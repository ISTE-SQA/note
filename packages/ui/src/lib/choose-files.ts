/**
 * Opens the system's file chooser — on a phone, the one that also offers the camera and the photos —
 * and hands over what was chosen, several at once. Nothing chosen calls nothing.
 *
 * Must run inside the gesture that asked for it: a chooser opened from anywhere else is refused by the
 * browser without a word, so a caller calls this from the click, tap or command itself.
 */
export function chooseFiles(take: (files: File[]) => void): void {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.addEventListener(
        "change",
        () => {
            const files = [...(input.files ?? [])];
            if (files.length > 0) {
                take(files);
            }
        },
        { once: true }
    );
    input.click();
}
