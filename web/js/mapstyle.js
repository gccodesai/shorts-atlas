// Shared by the atlas and the daily game: recolour the OpenFreeMap style to the "Paper"
// palette (off-white sea, warm grey land, hairline borders, quiet labels).
export const PAPER = { sea: '#FAFAF7', land: '#ECE9E3', border: '#D9D5CD', road: '#E4E1DA', label: '#8C877E', ink: '#141414' };

export function paperStyle(m) {
  for (const layer of m.getStyle().layers) {
    const set = (prop, val) => { try { m.setPaintProperty(layer.id, prop, val); } catch { /* not supported */ } };
    const id = layer.id;
    if (layer.type === 'background') set('background-color', PAPER.land);
    else if (layer.type === 'fill') set('fill-color', /water|ocean|sea|lake/.test(id) ? PAPER.sea : PAPER.land);
    else if (layer.type === 'line') set('line-color', /water|river/.test(id) ? PAPER.sea : /boundary|admin/.test(id) ? PAPER.border : PAPER.road);
    else if (layer.type === 'symbol') { set('text-color', PAPER.label); set('text-halo-color', PAPER.sea); }
  }
}
