export function isEditable(target) {
  const el =
    target instanceof Element ? target : target?.parentElement ?? null;
  if (!el) return false;
  return Boolean(
    el.closest("textarea, input, [contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only']")
  );
}

document.addEventListener(
  "contextmenu",
  (e) => {
    if (isEditable(e.target)) return;
    e.preventDefault();
  },
  true
);
