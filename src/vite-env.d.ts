/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Put in by `scripts/build.ts`: the Desks that it names, with commas between them. */
  readonly DESK_ORIGINS?: string;
}
