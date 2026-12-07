# Design notes

## Product constraint

The side panel is ~360px wide and one cohesive screen (not a tab set). Status is glanceable: connection name, reachability/live state, active agent call, and scoped controls for Developer tools (CDP) and Tabs.

## Visual alignment with Executor v2

- Shared monochrome light and dark theme tokens matching `@executor-js/ui` (`prefers-color-scheme: dark` automatic).
- Vendored Geist and Geist Mono fonts in `public/fonts/` — zero network requests on panel open.
- Hugeicons (`@hugeicons/react` + `@hugeicons/core-free-icons`) matching Executor's dashboards.
- Status icon uses pre-rendered corner-dot PNGs (`off`, `live`, `active`, `error`) and never paints badge text over the mark.

## Historical removals (v0.8–v0.12)

- Native host (path C) and companion (`:9230`) UI, permissions, and registration code.
- Local side-panel JPEG preview and multi-tab navigation bar.
