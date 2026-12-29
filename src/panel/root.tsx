import { useEffect, useState } from "react";
import { PanelApp } from "./App.tsx";
import { createExtensionAtoms, type ExtensionAtoms } from "./atoms.ts";
import { ExtensionClientLive, hasChromeRuntime } from "./client.ts";
import type { DevPreset } from "./dev-preview.ts";

const PRESETS: ReadonlyArray<{ readonly id: DevPreset; readonly label: string }> = [
  { id: "connected", label: "Connected" },
  { id: "active-call", label: "Active call" },
  { id: "paused", label: "Paused" },
  { id: "needs-key-hosted", label: "Setup (hosted)" },
  { id: "signing-in", label: "Signing in" },
  { id: "needs-key-local", label: "Setup (local)" },
  { id: "offline", label: "Offline" },
  { id: "unsupported", label: "No browser control" },
  { id: "timed-session", label: "Timed window" },
  { id: "wide-open", label: "Wide open" },
  { id: "sync-unsupported", label: "Sync: no server" },
  { id: "sync-empty", label: "Sync: no sites" },
  { id: "sync-partial", label: "Sync: in part" },
  { id: "sync-unconfirmed", label: "Sync: not confirmed" },
  { id: "sync-no-cookies", label: "Sync: no cookies" },
  { id: "sync-damaged", label: "Sync: damaged" },
];

const liveAtoms = createExtensionAtoms(ExtensionClientLive);

export function AppRoot() {
  if (import.meta.env.DEV && !hasChromeRuntime()) {
    return <DevPreviewHost />;
  }
  return <PanelApp atoms={liveAtoms} />;
}

function DevPreviewHost() {
  const [preview, setPreview] = useState<{
    readonly atoms: ExtensionAtoms;
    readonly setPreset: (preset: DevPreset) => void;
  } | null>(null);
  const [active, setActive] = useState<DevPreset>("connected");

  useEffect(() => {
    let cancelled = false;
    void import("./dev-preview.ts").then(({ createDevPreviewLayer }) => {
      if (cancelled) return;
      const dev = createDevPreviewLayer("connected");
      setPreview({
        atoms: createExtensionAtoms(dev.layer),
        setPreset: dev.setPreset,
      });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!preview) return null;

  return (
    <div className="flex min-h-dvh flex-col items-center gap-4 bg-muted/60 p-4">
      <div className="flex max-w-[400px] flex-wrap justify-center gap-1.5">
        {PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            onClick={() => {
              setActive(preset.id);
              preview.setPreset(preset.id);
            }}
            className={`rounded-md border px-2 py-1 text-[11px] ${
              active === preset.id
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-background text-muted-foreground hover:text-foreground"
            }`}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <div className="w-[360px] overflow-hidden rounded-xl border border-border bg-background shadow-sm">
        <PanelApp atoms={preview.atoms} autoBoot={false} />
      </div>
    </div>
  );
}
