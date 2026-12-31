function time(seconds) {
  const millis = Math.round(seconds * 1000);
  const minutes = Math.floor(millis / 60000);
  const remainder = (millis % 60000) / 1000;
  return minutes + ':' + (remainder < 10 ? '0' : '') + remainder;
}

// Preserve original positions even if a window is unusable.
export function choices(sections) {
  return Array.isArray(sections) ? sections.flatMap((part, index) => {
    if (!part || !Number.isFinite(part.start) || !Number.isFinite(part.end) ||
        part.start < 0 || part.end <= part.start || part.quality === 0) return [];
    return [{index, label: `Section ${index + 1} · ${time(part.start)} – ${time(part.end)}`}];
  }) : [];
}

// The host supplies display-safe reasons and owns search and playback.
export function sectionPicker({title, sections, reasons = [], previewAvailable, onSelect} = {}) {
  const host = document.createElement('div');
  const root = host.attachShadow({mode: 'open'});
  function add(parent, tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    parent.append(node);
    return node;
  }
  add(root, 'style', `
    :host { display:block; min-width:0; overflow-wrap:anywhere; color:var(--ink,#faf9fe);
      background:var(--panel,#1a1a21); padding:1rem; border-radius:1rem; line-height:1.5 }
    fieldset { min-inline-size:0; margin:0; padding:0; border:none }
    legend { padding:0; font-weight:bold }
    label { display:flex; align-items:center; gap:.6rem; min-height:44px; cursor:pointer }
    input { accent-color:var(--acc,#bba2ff); flex:none }
    label:focus-within { outline:2px solid var(--acc,#bba2ff); outline-offset:1px }
    p { color:var(--mute,#b3b2c1); margin:.5rem 0 0 }
  `);
  const name = title || 'Untitled recording';
  const options = choices(sections);
  if (options.length) {
    const group = add(root, 'fieldset');
    add(group, 'legend', 'Find matches for ' + name);
    for (const {index, label} of [{index: undefined, label: 'Whole recording'}, ...options]) {
      const row = add(group, 'label');
      const radio = add(row, 'input');
      radio.type = 'radio';
      radio.name = 'section';
      radio.checked = index === undefined;
      radio.addEventListener('change', () => {
        if (radio.checked) onSelect?.(index);
      });
      add(row, 'span', label);
    }
  } else {
    add(root, 'strong', name);
    add(root, 'p', 'No sections available. Use the regular search.');
  }
  if (Array.isArray(reasons)) {
    const lines = reasons.filter(reason => typeof reason === 'string' && reason.trim());
    if (lines.length) add(root, 'p', 'Why this match? ' + lines.join(' · '));
  }
  if (previewAvailable !== true) add(root, 'p', 'Audio preview unavailable.');
  return host;
}
