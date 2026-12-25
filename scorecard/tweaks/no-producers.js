// Sharing a producer gives no boost. Artists found that way can still be picked.
(() => { const rank = rankOf; rankOf = (g, ...a) => rank({...g, producer:null}, ...a); })()
