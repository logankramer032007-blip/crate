// "Played by the same listeners" gives no boost. Artists found that way can still be picked.
(() => { const rank = rankOf; rankOf = (g, ...a) => rank({...g, listeners:null}, ...a); })()
