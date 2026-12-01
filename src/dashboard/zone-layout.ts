import type {ZoneDistance} from '../analytics/types.js';

/** A zone's coordinate in the dashboard layout. */
export interface ZonePoint {
  zone: string;
  x: number;
  y: number;
}

interface Edge {
  a: number;
  b: number;
  km: number;
}

const COLUMN_WIDTH = 84;
const ROW_HEIGHT = 74;
const COMPONENT_GAP = 16;

function fitComponent(zones: string[], edges: Edge[]): ZonePoint[] {
  const radius = Math.max(
    COLUMN_WIDTH,
    (Math.sqrt(zones.length) * COLUMN_WIDTH) / 2,
  );
  // Золотой угол даёт устойчивое начальное положение, даже если матрица расстояний неполная.
  const points = zones.map((zone, index) => {
    const angle = index * Math.PI * (3 - Math.sqrt(5));
    const r = radius * Math.sqrt(index / zones.length);
    return {zone, x: r * Math.cos(angle), y: r * Math.sin(angle)};
  });
  const positive = edges
    .flatMap((edge) => (edge.km > 0 ? [edge.km] : []))
    .sort((a, b) => a - b);
  const median = positive[Math.floor(positive.length / 2)] ?? 1;
  const targets = edges.map(({a, b, km}) => ({
    a: points[a]!,
    b: points[b]!,
    // Сжимаем дальние связи, а для близких сохраняем зазор на один гексагон.
    length: COLUMN_WIDTH * Math.max(1, Math.min(5, 2 * Math.sqrt(km / median))),
  }));
  const degree = new Map(points.map((point) => [point, 0]));
  for (const {a, b} of targets) {
    degree.set(a, degree.get(a)! + 1);
    degree.set(b, degree.get(b)! + 1);
  }
  for (let iteration = 0; iteration < 100; iteration++) {
    const step = 0.65 - iteration * 0.004;
    for (const {a, b, length} of targets) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const actual = Math.hypot(dx, dy);
      if (actual < 0.001) {
        continue;
      }
      const shift = ((actual - length) / actual) * step;
      const sa = shift / degree.get(a)!;
      const sb = shift / degree.get(b)!;
      a.x += dx * sa;
      a.y += dy * sa;
      b.x -= dx * sb;
      b.y -= dy * sb;
    }
  }

  // Сохраняем координаты раскладки, пока гексагоны не пересекаются.
  const placed: ZonePoint[] = [];
  const free = (x: number, y: number) =>
    placed.every(
      (point) =>
        Math.abs(point.x - x) >= COLUMN_WIDTH ||
        Math.abs(point.y - y) >= ROW_HEIGHT,
    );
  for (const point of points) {
    if (!free(point.x, point.y)) {
      let placement: {x: number; y: number; distance: number} | undefined;
      for (let ring = 1; !placement; ring++) {
        for (let dy = -ring; dy <= ring; dy++) {
          for (let dx = -ring; dx <= ring; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) {
              continue;
            }
            const x = point.x + (dx * COLUMN_WIDTH) / 2;
            const y = point.y + (dy * ROW_HEIGHT) / 2;
            if (!free(x, y)) {
              continue;
            }
            const distance = Math.hypot(x - point.x, y - point.y);
            if (!placement || distance < placement.distance) {
              placement = {x, y, distance};
            }
          }
        }
      }
      point.x = placement.x;
      point.y = placement.y;
    }
    point.x = Math.round(point.x);
    point.y = Math.round(point.y);
    placed.push(point);
  }
  return points;
}

/** Derives a two-dimensional layout from pairwise zone distances. */
export function layoutZones(distances: ZoneDistance[]): ZonePoint[] {
  const zones = [
    ...new Set(
      distances.flatMap((distance) => [distance.zone_a, distance.zone_b]),
    ),
  ].sort();
  const adjacent = new Map(
    zones.map((zone) => [zone, new Map<string, number>()]),
  );
  for (const {zone_a: a, zone_b: b, distance_km: km} of distances) {
    if (a === b) {
      continue;
    }
    adjacent.get(a)!.set(b, km);
    adjacent.get(b)!.set(a, km);
  }

  const visited = new Set<string>();
  const result: ZonePoint[] = [];
  let left = 0;
  let top = 0;
  let rowBottom = 0;
  const rowWidth = Math.max(760, Math.sqrt(zones.length) * COLUMN_WIDTH * 2);
  for (const root of zones) {
    if (visited.has(root)) {
      continue;
    }
    const component = [root];
    visited.add(root);
    for (const zone of component) {
      for (const neighbor of adjacent.get(zone)!.keys()) {
        if (visited.has(neighbor)) {
          continue;
        }
        visited.add(neighbor);
        component.push(neighbor);
      }
    }
    component.sort();
    const indexes = new Map(component.map((zone, index) => [zone, index]));
    const edges = component.flatMap((zone, a) =>
      [...adjacent.get(zone)!.entries()]
        .sort(([x], [y]) => (x < y ? -1 : Number(x !== y)))
        .flatMap(([neighbor, km]) => {
          const b = indexes.get(neighbor)!;
          return a < b ? [{a, b, km}] : [];
        }),
    );
    const points = fitComponent(component, edges);
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const {x, y} of points) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    const width = maxX - minX + COLUMN_WIDTH;
    const height = maxY - minY + ROW_HEIGHT;
    if (left > 0 && left + width > rowWidth) {
      left = 0;
      top = rowBottom + COMPONENT_GAP;
    }
    for (const point of points) {
      result.push({
        zone: point.zone,
        x: point.x - minX + left + COLUMN_WIDTH / 2,
        y: point.y - minY + top + ROW_HEIGHT / 2,
      });
    }
    left += width + COMPONENT_GAP;
    rowBottom = Math.max(rowBottom, top + height);
  }
  return result;
}
