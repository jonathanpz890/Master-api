// Mirrors the P1S worker's Bambu process profiles for a 0.4 mm nozzle.
// These are quote settings, not a substitute for a P1S machine profile.
export function p1sSettings(height: number, material: string) {
  if (![0.12, 0.2, 0.28].includes(height)) throw new Error('Unknown P1S layer height');
  const fine = height === 0.12;
  const draft = height === 0.28;
  // The free filament profile is locked. Bound line speed by the P1S
  // volumetric rate using the widest requested line and first layer.
  const flow = material === 'TPU' ? 3.2 : 12;
  const limit = Math.floor(flow / (0.5 * Math.max(height, 0.2)));
  const settings = {
    layers_and_perimeters: {
      layer_height: {
        layer_height: height,
        perimeters: 2,
        top_layers: draft ? 4 : 5,
        bottom_layers: fine ? 5 : 3,
      },
    },
    extrusion_width: {
      default: 0.42,
      first_layer: 0.5,
      perimeter: 0.45,
      external_perimeter: 0.42,
      infill: 0.45,
      solid_infill: 0.42,
      top_infill: 0.42,
      support: 0.42,
    },
    speed: {
      perimeters: fine ? 150 : draft ? 200 : 300,
      small_perimeters: '50%',
      external_perimeters: fine ? 60 : 200,
      infill: fine ? 180 : draft ? 200 : 270,
      solid_infill: fine ? 180 : draft ? 200 : 250,
      top_solid_infill: fine ? 150 : 200,
      support_material: 150,
      support_material_interface: 80,
      gap_fill: fine ? 230 : draft ? 200 : 250,
      ironing: 30,
      travel: 500,
      travel_z: 20,
      first_layer: 50,
      first_layer_infill: 105,
      bridge: 50,
    },
    acceleration: {
      default: fine ? 4000 : 10000,
      first_layer: 500,
      perimeter: 0,
      external_perimeter: fine ? 2000 : 5000,
      infill: '100%',
      solid_infill: 0,
      top_solid_infill: 2000,
      travel: 9000,
      bridge: 0,
    },
    overhang: {
      enable_overhang_speed: true,
      speed_0: fine ? 60 : 0,
      speed_1: fine ? 30 : 50,
      speed_2: fine ? 10 : 30,
      speed_3: 10,
    },
  };
  for (const k of Object.keys(settings.speed) as (keyof typeof settings.speed)[]) {
    if (k === 'travel' || k === 'travel_z' || k === 'small_perimeters') continue;
    settings.speed[k] = Math.min(limit, settings.speed[k]);
  }
  return settings;
}
