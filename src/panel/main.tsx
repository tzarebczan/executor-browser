import { RegistryProvider } from "@effect/atom-react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../ui/styles/globals.css";
import { AppRoot } from "./root.tsx";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <RegistryProvider>
        <AppRoot />
      </RegistryProvider>
    </StrictMode>,
  );
}
