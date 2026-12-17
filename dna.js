// Render existing evidence only. Opening the panel never adds a learning event.
(() => {
  const byId = id => document.getElementById(id);
  const features = ["Overall sound", "Mood", "Energy", "Style", "Vocals", "Instruments",
    "Production", "Setting", "Novelty", "Shared qualities", "Description"];
  const element = (tag, text) => Object.assign(document.createElement(tag), {textContent:text});
  let limit = 12;

  globalThis.renderDNA = ({events, model, paused, implicit, taste, songs,
    onPause, onImplicit, onRemove, onReset, onExport}) => {
    byId("tasteDNA").classList.remove("hidden");
    const pause = byId("dnaPause"), listen = byId("dnaImplicit");
    pause.checked = paused;
    pause.onchange = () => onPause(pause.checked);
    listen.checked = implicit;
    listen.disabled = paused;
    listen.onchange = () => onImplicit(listen.checked);
    byId("dnaExport").onclick = () => onExport();
    byId("dnaReset").onclick = () => {
      if (confirm("Delete ratings, listening signals, learned preferences, notes and hidden artist choices from this browser? This cannot be undone.")) {
        limit = 12;
        onReset();
      }
    };

    // Signs describe learned adjustments. Raw coefficients aren't probabilities.
    const list = byId("dnaFactors");
    list.replaceChildren();
    const count = model?.count || 0;
    const strongest = features.map((label,i) => ({label, value:model?.weights?.[i]}))
      .filter(f => Number.isFinite(f.value) && Math.abs(f.value) >= 0.02)
      .sort((a,b) => Math.abs(b.value)-Math.abs(a.value)).slice(0,3);
    let state = "Learning", note = "Rate songs you enjoy and songs you’d pass on. Crate needs a mix of both to spot useful differences.";
    if (paused) {
      state = "Paused";
      note = "Resume personalization to use your profile for new picks.";
    } else if (model?.rollback) {
      state = "Base mix";
      note = "Recent feedback didn’t support the learned adjustments, so Crate has returned to the base mix for this sound.";
    } else if (count >= 6 && model.confidence >= 0.35 && strongest.length) {
      state = "Personalized";
      note = "For music like your most recently rated picks, these factors get the biggest adjustments. Other searches can have a different mix.";
      for (const {label,value} of strongest) {
        const row = element("li",label);
        row.append(element("strong", value > 0 ? "More weight" : "Less weight"));
        list.append(row);
      }
    }
    byId("dnaState").textContent = state;
    byId("dnaNote").textContent = note;

    const activity = byId("dnaActivity"), items = byId("dnaList"), more = byId("dnaMore");
    const latest = new Map();
    for (const e of events) latest.set(e.id,e);
    const likes = new Set(taste.likes), passes = new Set(taste.passes);
    const ids = [...new Set([...latest.keys()].reverse().concat([...likes].reverse(), [...passes].reverse()))];
    byId("dnaCount").textContent = ids.length;
    const activeIndex = [...items.querySelectorAll("button")].indexOf(document.activeElement);
    activity.hidden = !ids.length;
    const draw = () => {
      items.replaceChildren();
      for (const id of ids.slice(0,limit)) {
        const song = songs.get(id) || latest.get(id) || taste.hidden?.find(s => s.id === id);
        const title = song?.title || "Unavailable song";
        const kind = likes.has(id) ? "Liked" : passes.has(id) ? "Disliked" : "Listening signal";
        const label = element("div",title);
        label.append(element("span",[song?.artist,kind].filter(Boolean).join(" · ")));
        const remove = element("button","Remove");
        remove.type = "button";
        remove.setAttribute("aria-label",["Remove feedback for", title, song?.artist].filter(Boolean).join(" "));
        remove.onclick = () => onRemove(id);
        const row = document.createElement("li");
        row.append(label,remove);
        items.append(row);
      }
      more.hidden = ids.length <= limit;
    };
    activity.ontoggle = () => { if (activity.open) draw(); };
    more.onclick = () => {
      const next = limit;
      limit += 12;
      draw();
      items.querySelectorAll("button")[next]?.focus();
    };
    if (activity.open) draw();
    else items.replaceChildren();
    if (activeIndex >= 0) {
      const buttons = items.querySelectorAll("button");
      (buttons[Math.min(activeIndex,buttons.length-1)] || pause).focus();
    }
  };
})();
