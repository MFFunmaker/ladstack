---
name: INTERFACE_USABILITY
applies: Pages, components, forms, and flows that a person uses.
paths: [resources/views/**, app/Livewire/**, resources/js/**, resources/css/**]
pairsWith: [FEATURE_IMPLEMENTATION, FEATURE_HARDENING, REVIEW_AND_FIX]
---

# Interface usability

Judge the interface by using it. When the tooling allows, exercise the flow in a browser and check the browser logs for errors the tests never trigger.

- **Follow the existing system.** Reuse the nearest similar Blade, Livewire, and Flux surface and the repository's components before inventing a new visual pattern.
- **Cover every state.** Loading, empty, error, success, and disabled states exist, and each says what happened and what to do next.
- **Forms.** Every field has a label. Validation errors appear next to their field in plain language. Input survives a failed submit. Destructive actions ask for confirmation. Double submits are prevented.
- **Keyboard and focus.** Everything works from the keyboard, focus is visible, and focus moves sensibly when dialogs open and close.
- **Layout.** Pages work at phone width without horizontal scrolling, tap targets are large enough, and truncation never hides meaning.
- **Words.** Buttons say what they do. Messages name the thing and the problem. Users never see internal codes or stack traces.
- **Access.** Images have alt text, controls have accessible names, and color is never the only signal.

If you can't run a browser, say which states you verified by test or by reading the rendered output. Don't present unreviewed interface work as reviewed.
