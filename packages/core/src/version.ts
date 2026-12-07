declare const __CUE_VERSION__: string | undefined;

/** Release version, injected by the npm bundle (packages/cli/scripts/bundle.mjs); "0.0.0-dev" in workspace builds. */
export const VERSION: string = typeof __CUE_VERSION__ === "string" ? __CUE_VERSION__ : "0.0.0-dev";
