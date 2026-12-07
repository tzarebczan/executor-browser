import { RegistryProvider } from "@effect/atom-react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createExtensionAtoms } from "../panel/atoms.ts";
import { ExtensionClientLive, hasChromeRuntime } from "../panel/client.ts";
import "../ui/styles/globals.css";
import { OptionsApp } from "./OptionsApp.tsx";

async function mount() {
  const layer =
    !hasChromeRuntime() && import.meta.env.DEV
      ? (await import("../panel/dev-preview.ts")).createDevPreviewLayer("connected").layer
      : ExtensionClientLive;
  const atoms = createExtensionAtoms(layer);
  const rootEl = document.getElementById("root");
  if (!rootEl) return;
  createRoot(rootEl).render(
    <StrictMode>
      <RegistryProvider>
        <OptionsApp atoms={atoms} />
      </RegistryProvider>
    </StrictMode>,
  );
}

void mount();
