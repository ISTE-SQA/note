/**
 * Re-exported for the shell's own code.
 *
 * The number itself lives in `packages/client/native-contract.ts`, beside the Vite plugin that emits
 * it into the build, because that is where the rule about raising it is written down. This file
 * exists so a component can import it through the `@/` alias like everything else rather than
 * reaching out of `src/` with a relative path.
 */
export { shellNativeContract } from "../../native-contract";
