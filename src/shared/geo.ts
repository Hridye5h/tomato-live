import { z } from 'zod';

export const latSchema = z.number().min(-90).max(90);
export const lngSchema = z.number().min(-180).max(180);
export const pointSchema = z.object({ lat: latSchema, lng: lngSchema });
export type Point = z.infer<typeof pointSchema>;

const METRES_PER_DEGREE = 111_320;

/** A random point at most `radiusM` metres from the centre, spread evenly over the area. */
export function randomPointNear(center: Point, radiusM: number): Point {
  const distance = radiusM * Math.sqrt(Math.random());
  const angle = Math.random() * 2 * Math.PI;
  // A degree of longitude gets shorter away from the equator.
  const lngScale = Math.max(Math.cos((center.lat * Math.PI) / 180), 0.01);
  const lat = center.lat + (distance * Math.cos(angle)) / METRES_PER_DEGREE;
  const lng = center.lng + (distance * Math.sin(angle)) / (METRES_PER_DEGREE * lngScale);
  return { lat: Math.min(90, Math.max(-90, lat)), lng: ((lng + 540) % 360) - 180 };
}
