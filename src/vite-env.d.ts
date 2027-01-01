/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Put in by `scripts/build.ts`. Nothing is there in the tests and in the dev preview. */
  readonly DESK_ORIGINS?: readonly string[];
}
