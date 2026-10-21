export interface ViewPreset {
  camera?: { position: [number, number, number]; target: [number, number, number] };
  id: string;
  label: string;
  yaw: number;
  pitch: number;
  zoom: number;
  movements: {
    node: string;
    x: number;
    y: number;
    z: number;
    rotation: number;
    rotationX?: number;
    rotationY?: number;
  }[];
}
export interface ColorOption {
  nodePaths?: string[];
  id: string;
  label: string;
  nodes: string;
  colors: string[];
}
export interface ProductStudio {
  model: string;
  presets: ViewPreset[];
  options: ColorOption[];
  price: string;
  sections: { id: string; title: string; content: string }[];
}
export type ViewerProduct = Pick<ProductStudio, 'model' | 'options'>;

export function defaultStudio(slug: string): ProductStudio {
  const magic = slug === 'stash-box';
  const closed = magic
    ? [
        { node: 'Lid', x: 0, y: 0, z: 0, rotation: 0, rotationX: 117.3 },
        { node: 'Right door', x: 0, y: 0, z: 0, rotation: -65.35 },
        { node: 'Left door', x: 0, y: 0, z: 0, rotation: 65.3 },
      ]
    : [];
  return {
    model: magic ? '/models/product-studio/magic-box.glb' : '',
    price: '',
    sections: [],
    presets: [
      { id: 'overview', label: 'Overview', yaw: 35, pitch: 15, zoom: 1, movements: closed },
      { id: 'front', label: 'Front', yaw: 0, pitch: 0, zoom: 1, movements: closed },
      {
        id: 'inside',
        label: 'Inside',
        yaw: 35,
        pitch: 55,
        zoom: 1.1,
        movements: magic
          ? [
              { node: 'occurrence of Tray', x: 0, y: 0, z: 0.07, rotation: 0 },
              { node: 'occurrence of Drawer', x: 0.06, y: 0, z: 0, rotation: 0 },
            ]
          : [],
      },
      { id: 'back', label: 'Back', yaw: 180, pitch: 15, zoom: 1, movements: closed },
    ],
    options: magic
      ? [
          { id: 'exterior', label: 'Exterior', nodes: 'wall,door', colors: [] },
          { id: 'interior', label: 'Interior', nodes: '*', colors: [] },
          { id: 'accent', label: 'Accent', nodes: 'lid,squeegee', colors: [] },
        ]
      : [],
  };
}

/** Reject malformed or excessive editor payloads before storing them. */
export function validateStudio(value: unknown): value is ProductStudio {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as ProductStudio;
  const text = (v: unknown, max: number, required = false) =>
    typeof v === 'string' && v.length <= max && (!required || Boolean(v.trim()));
  const array = (v: unknown, max: number) => Array.isArray(v) && v.length <= max;
  const number = (v: unknown, min: number, max: number) =>
    typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
  if (
    !text(s.model, 2048) ||
    (s.model && !/^(\/(?!\/)|https?:\/\/)/i.test(s.model)) ||
    !text(s.price, 100)
  )
    return false;
  if (!array(s.presets, 16) || !s.presets.length || !array(s.options, 16) || !array(s.sections, 20))
    return false;
  if (
    new Set(s.presets.map((p) => p?.id)).size !== s.presets.length ||
    new Set(s.options.map((o) => o?.id)).size !== s.options.length
  )
    return false;
  return (
    s.presets.every(
      (p) =>
        p &&
        text(p.id, 80, true) &&
        text(p.label, 160, true) &&
        number(p.yaw, -360, 360) &&
        number(p.pitch, -360, 360) &&
        number(p.zoom, 0.3, 2) &&
        array(p.movements, 100) &&
        p.movements.every(
          (m) =>
            m &&
            text(m.node, 200, true) &&
            ['x', 'y', 'z', 'rotation'].every((k) =>
              number(m[k as keyof typeof m], -10000, 10000),
            ) &&
            ['rotationX', 'rotationY'].every(
              (k) =>
                m[k as keyof typeof m] === undefined ||
                number(m[k as keyof typeof m], -10000, 10000),
            ),
        ),
    ) &&
    s.options.every(
      (o) =>
        o &&
        text(o.id, 80, true) &&
        /^[a-z0-9_-]+$/i.test(o.id) &&
        !['__proto__', 'constructor', 'prototype'].includes(o.id) &&
        text(o.label, 160, true) &&
        text(o.nodes, 500, true) &&
        (o.nodePaths === undefined ||
          (array(o.nodePaths, 1000) &&
            new Set(o.nodePaths).size === o.nodePaths.length &&
            o.nodePaths.every(
              (path) => text(path, 200, true) && /^path:\d+(\/\d+)*$/.test(path),
            ))) &&
        array(o.colors, 40) &&
        o.colors.every((c) => typeof c === 'string' && /^#[a-f0-9]{6}$/i.test(c)),
    ) &&
    s.sections.every(
      (s) => s && text(s.id, 80, true) && text(s.title, 160, true) && text(s.content, 4000),
    )
  );
}
