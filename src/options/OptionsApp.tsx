import { useAtomMount, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import type { ExtensionAtoms } from "../panel/atoms.ts";
import { BrowserSettingsForm } from "../panel/BrowserSettingsForm.tsx";
import { Brand } from "../ui/components/brand.tsx";
import { Button } from "../ui/components/button.tsx";

export function OptionsApp({ atoms }: { readonly atoms: ExtensionAtoms }) {
  useAtomMount(atoms.subscribeStorageAtom);
  const status = Option.getOrUndefined(AsyncResult.value(useAtomValue(atoms.statusAtom)));
  // Undefined until Chrome has answered.
  const shortcut = Option.getOrUndefined(AsyncResult.value(useAtomValue(atoms.shortcutAtom)));
  const openSidePanel = useAtomSet(atoms.openSidePanelAtom);

  return (
    <main className="mx-auto flex w-full max-w-[420px] flex-col gap-3.5 p-4">
      <header className="flex items-center justify-between gap-2">
        <Brand page="options" />
        <Button type="button" variant="outline" size="xs" onClick={() => openSidePanel()}>
          Open side panel
        </Button>
      </header>
      <BrowserSettingsForm atoms={atoms} settings={status?.settings} />
      <section
        aria-label="Keyboard shortcut"
        className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3.5 text-xs"
      >
        <h2 className="flex items-center justify-between gap-2 font-medium">
          Pause agents from any tab
          {shortcut && (
            <kbd className="rounded-sm border border-input bg-muted px-1.5 py-0.5 font-mono text-[11px]">
              {shortcut}
            </kbd>
          )}
        </h2>
        <p className="text-muted-foreground">
          {shortcut
            ? "Press it again to let them continue. You can change it at"
            : shortcut === ""
              ? "No shortcut is set. Set one at"
              : "You can set the shortcut at"}{" "}
          <span className="font-mono text-[11px] whitespace-nowrap">
            chrome://extensions/shortcuts
          </span>
          .
        </p>
      </section>
    </main>
  );
}
