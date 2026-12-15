// Shared by the atlas and the daily game: recolour the light OpenFreeMap style to the
// page's dark palette.
export function darken(m) {
  for (const layer of m.getStyle().layers) {
    const set = (prop, val) => { try { m.setPaintProperty(layer.id, prop, val); } catch { /* not supported */ } };
    const id = layer.id;
    if (layer.type === 'background') set('background-color', '#1B1815');
    else if (layer.type === 'fill') set('fill-color', /water|ocean|sea|lake/.test(id) ? '#141210' : '#2C2622');
    else if (layer.type === 'line') set('line-color', /water|river/.test(id) ? '#141210' : /boundary|admin/.test(id) ? '#4A413A' : '#3A322C');
    else if (layer.type === 'symbol') { set('text-color', '#B5ABA0'); set('text-halo-color', '#141210'); }
  }
}
