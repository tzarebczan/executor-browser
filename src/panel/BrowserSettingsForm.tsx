import { useAtomSet } from "@effect/atom-react";
import { Tick02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Exit } from "effect";
import { useId, useState } from "react";
import { DEFAULT_GROUP_TITLE, type RedactedSettings } from "../contracts/settings.ts";
import { Button } from "../ui/components/button.tsx";
import { Input } from "../ui/components/input.tsx";
import type { ExtensionAtoms } from "./atoms.ts";

/** The names that the user gives this browser and its tab group. The panel and the options page share it. */
export function BrowserSettingsForm({
  atoms,
  settings,
}: {
  readonly atoms: ExtensionAtoms;
  readonly settings: RedactedSettings | undefined;
}) {
  const id = useId();
  const saveSettings = useAtomSet(atoms.saveSettingsAtom, { mode: "promiseExit" });
  const [name, setName] = useState<string | null>(null);
  const [group, setGroup] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<"saved" | "failed" | null>(null);

  const save = async () => {
    if (!settings || saving) return;
    setSaving(true);
    setResult(null);
    const exit = await saveSettings({
      connectionLabel: (name ?? settings.connectionLabel).trim(),
      groupTitle: (group ?? settings.groupTitle).trim() || DEFAULT_GROUP_TITLE,
    });
    setSaving(false);
    if (Exit.isFailure(exit)) return setResult("failed");
    setName(null);
    setGroup(null);
    setResult("saved");
  };

  return (
    <form
      aria-label="Settings"
      className="flex flex-col gap-3.5 rounded-lg border border-border bg-card p-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-name`} className="text-xs font-medium">
          Browser name
        </label>
        <Input
          id={`${id}-name`}
          type="text"
          placeholder="Automatic"
          autoComplete="off"
          disabled={!settings}
          value={name ?? settings?.connectionLabel ?? ""}
          onChange={(event) => {
            setName(event.target.value);
            setResult(null);
          }}
        />
        <p className="text-xs text-muted-foreground">How agents and your other devices see it.</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-group`} className="text-xs font-medium">
          Tab group name
        </label>
        <Input
          id={`${id}-group`}
          type="text"
          autoComplete="off"
          disabled={!settings}
          value={group ?? settings?.groupTitle ?? DEFAULT_GROUP_TITLE}
          onChange={(event) => {
            setGroup(event.target.value);
            setResult(null);
          }}
        />
      </div>
      <div className="flex items-center gap-3">
        <Button type="submit" size="sm" disabled={!settings} loading={saving}>
          Save
        </Button>
        {result === "saved" && (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-live">
            <HugeiconsIcon icon={Tick02Icon} size={13} strokeWidth={2.2} aria-hidden />
            Saved
          </span>
        )}
        {result === "failed" && (
          <span role="alert" className="text-xs text-destructive">
            Could not save. Try again.
          </span>
        )}
      </div>
    </form>
  );
}
