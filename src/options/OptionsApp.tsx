import { useAtomMount, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Tick02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Exit, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import type { ExtensionAtoms } from "../panel/atoms.ts";
import { Button } from "../ui/components/button.tsx";
import { Input } from "../ui/components/input.tsx";

export function OptionsApp({ atoms }: { readonly atoms: ExtensionAtoms }) {
  useAtomMount(atoms.subscribeStorageAtom);
  const statusResult = useAtomValue(atoms.statusAtom);
  const saveSettings = useAtomSet(atoms.saveSettingsAtom, { mode: "promiseExit" });
  const openSidePanel = useAtomSet(atoms.openSidePanelAtom);

  const status = Option.getOrUndefined(AsyncResult.value(statusResult));
  const ready = status !== undefined;
  const [groupTitleDraft, setGroupTitleDraft] = useState<string | null>(null);
  const [connectionLabelDraft, setConnectionLabelDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState("");
  const [saveError, setSaveError] = useState("");

  const groupTitle = groupTitleDraft ?? (status?.settings.groupTitle || "Executor");
  const connectionLabel = connectionLabelDraft ?? (status?.settings.connectionLabel || "");

  const handleSave = async () => {
    if (!ready || saving) return;
    setSaving(true);
    setSavedNotice("");
    setSaveError("");
    const exit = await saveSettings({
      groupTitle: groupTitle.trim() || "Executor",
      connectionLabel: connectionLabel.trim(),
    });
    setSaving(false);
    if (Exit.isSuccess(exit)) {
      setGroupTitleDraft(null);
      setConnectionLabelDraft(null);
      setSavedNotice("Saved.");
    } else {
      setSaveError("Could not save settings.");
    }
  };

  return (
    <main className="mx-auto flex w-full max-w-[380px] flex-col gap-4 p-4">
      <header className="flex items-center gap-2 border-b border-border pb-3 font-mono text-[14px] font-medium tracking-[-0.03em]">
        <img src="./icons/icon48.png" alt="" className="size-5 rounded-[4px]" />
        <span>executor</span>
        <span className="rounded border border-border px-1.5 py-px font-sans text-[11px] font-normal text-muted-foreground">
          options
        </span>
      </header>

      <div className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3.5">
        <p className="text-xs text-muted-foreground">
          Day-to-day setup lives in the side panel. Click the extension icon or open it below.
        </p>
        <Button type="button" variant="outline" onClick={() => openSidePanel()}>
          Open side panel
        </Button>
      </div>

      <form
        className="flex flex-col gap-3.5 rounded-lg border border-border bg-card p-3.5"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSave();
        }}
      >
        <div className="flex flex-col gap-1.5">
          <label htmlFor="connectionLabel" className="text-xs font-medium text-muted-foreground">
            Browser label
          </label>
          <Input
            id="connectionLabel"
            type="text"
            placeholder="Optional (e.g. work, brave)"
            autoComplete="off"
            disabled={!ready}
            value={connectionLabel}
            onChange={(event) => {
              setConnectionLabelDraft(event.target.value);
              if (savedNotice) setSavedNotice("");
              if (saveError) setSaveError("");
            }}
          />
          <p className="text-[11px] text-muted-foreground">
            Preferred connection name when connecting a second browser or profile. Reconnects
            automatically if live.
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="groupTitle" className="text-xs font-medium text-muted-foreground">
            Tab group title
          </label>
          <Input
            id="groupTitle"
            type="text"
            autoComplete="off"
            disabled={!ready}
            value={groupTitle}
            onChange={(event) => {
              setGroupTitleDraft(event.target.value);
              if (savedNotice) setSavedNotice("");
              if (saveError) setSaveError("");
            }}
          />
        </div>

        <Button type="submit" id="save" disabled={!ready} loading={saving}>
          Save
        </Button>

        {savedNotice && (
          <p
            id="optStatus"
            role="status"
            aria-live="polite"
            className="inline-flex items-center gap-1.5 text-xs text-live"
          >
            <HugeiconsIcon icon={Tick02Icon} size={13} strokeWidth={2.2} aria-hidden />
            <span>{savedNotice}</span>
          </p>
        )}

        {saveError && (
          <p id="optError" role="alert" className="text-xs text-destructive">
            {saveError}
          </p>
        )}
      </form>
    </main>
  );
}
